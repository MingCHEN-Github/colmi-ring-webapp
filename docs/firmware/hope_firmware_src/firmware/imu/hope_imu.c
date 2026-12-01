#include "hope_imu.h"

static uint16_t get16(const uint8_t *p)
{
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static uint32_t get32(const uint8_t *p)
{
    return (uint32_t)get16(p) | ((uint32_t)get16(p + 2) << 16);
}

static void put16(uint8_t *p, uint16_t value)
{
    p[0] = (uint8_t)value;
    p[1] = (uint8_t)(value >> 8);
}

static void put32(uint8_t *p, uint32_t value)
{
    put16(p, (uint16_t)value);
    put16(p + 2, (uint16_t)(value >> 16));
}

static void finish(uint8_t frame[16])
{
    uint8_t sum = 0;
    unsigned i;
    for (i = 0; i < 15; ++i)
        sum = (uint8_t)(sum + frame[i]);
    frame[15] = sum;
}

void hope_imu_encode_record(const struct hope_imu_record *r,
                            uint8_t a[16], uint8_t b[16])
{
    a[0] = b[0] = HOPE_IMU_DATA_OPCODE;
    a[1] = 0x10;
    b[1] = 0x11;
    put32(a + 2, r->sequence);
    put32(b + 2, r->sequence);
    put32(a + 6, r->timestamp_ticks);
    put16(a + 10, (uint16_t)r->accel[0]);
    put16(a + 12, (uint16_t)r->accel[1]);
    put16(b + 6, (uint16_t)r->accel[2]);
    put16(b + 8, (uint16_t)r->gyro[0]);
    put16(b + 10, (uint16_t)r->gyro[1]);
    put16(b + 12, (uint16_t)r->gyro[2]);
    a[14] = (uint8_t)r->flags;
    b[14] = (uint8_t)(r->flags >> 8);
    finish(a);
    finish(b);
}

void hope_imu_encode_metadata(const struct hope_imu_metadata *m,
                              uint8_t frame[16])
{
    frame[0] = HOPE_IMU_META_OPCODE;
    frame[1] = HOPE_IMU_VERSION;
    frame[2] = m->who_am_i;
    frame[3] = m->ctrl1_xl;
    frame[4] = m->ctrl2_g;
    frame[5] = m->fifo_ctrl3;
    frame[6] = m->fifo_ctrl4;
    frame[7] = m->ctrl10_c;
    put32(frame + 8, m->tick_ns);
    put16(frame + 12, m->odr_hz);
    frame[14] = m->capabilities;
    finish(frame);
}

void hope_imu_parser_init(struct hope_imu_parser *p)
{
    unsigned i;
    uint8_t *bytes = (uint8_t *)p;
    for (i = 0; i < sizeof(*p); ++i)
        bytes[i] = 0;
    p->pending_flags = HOPE_IMU_CLOCK_DISCONTINUITY;
}

void hope_imu_parser_loss(struct hope_imu_parser *p, uint16_t flags)
{
    p->pending_flags |= (uint16_t)(flags | HOPE_IMU_PAIRING_GAP);
    p->seen = 0;
    p->have_slot = 0;
    p->emitted = 0;
    p->seek_timestamp = 1;
}

int hope_imu_parser_feed(struct hope_imu_parser *p, uint8_t tag,
                         const uint8_t d[6], struct hope_imu_record *r)
{
    uint8_t sensor = (uint8_t)(tag >> 3);
    uint8_t slot = (uint8_t)((tag >> 1) & 3u);
    uint8_t bits = tag;
    uint8_t parity = 0;
    uint8_t channel;
    unsigned i;
    while (bits) {
        parity ^= (uint8_t)(bits & 1u);
        bits >>= 1;
    }
    if (parity) {
        hope_imu_parser_loss(p, HOPE_IMU_SENSOR_ERROR);
        return 0;
    }
    if (sensor == 5) {
        hope_imu_parser_loss(p, HOPE_IMU_CONFIG_CHANGED);
        return 0;
    }
    if (sensor != 1 && sensor != 2 && sensor != 4) {
        hope_imu_parser_loss(p, HOPE_IMU_SENSOR_ERROR);
        return 0;
    }
    if (p->seek_timestamp) {
        if (sensor != 4)
            return 0;
        p->seek_timestamp = 0;
    }
    if (p->have_slot && p->slot != slot) {
        if (p->seen && !p->emitted)
            p->pending_flags |= HOPE_IMU_PAIRING_GAP;
        if (((p->slot + 1u) & 3u) != slot)
            p->pending_flags |= HOPE_IMU_PAIRING_GAP;
        p->seen = 0;
        p->emitted = 0;
    }
    p->slot = slot;
    p->have_slot = 1;
    if (p->emitted)
        return 0;
    channel = sensor == 1 ? 2u : sensor == 2 ? 1u : 4u;
    if (p->seen & channel) {
        /* Duplicate channels cannot be paired confidently with an earlier
         * member of this slot; never replace missing values with zero. */
        hope_imu_parser_loss(p, HOPE_IMU_PAIRING_GAP);
        return 0;
    }
    if (sensor == 4) {
        /* DEC_TS_BATCH=1 records a hardware clock timestamp for each slot.
         * Equal configured BDR_XL/BDR_GY values should be reported as0x44. */
        if (d[5] != 0x44) {
            hope_imu_parser_loss(p, HOPE_IMU_CONFIG_CHANGED);
            return 0;
        }
        p->ticks = get32(d);
    } else {
        int16_t *axes = sensor == 1 ? p->gyro : p->accel;
        for (i = 0; i < 3; ++i)
            axes[i] = (int16_t)get16(d + i * 2);
    }
    p->seen |= channel;
    if (p->seen != 7)
        return 0;
    r->sequence = p->next_sequence++;
    r->timestamp_ticks = p->ticks;
    r->flags = p->pending_flags;
    if (p->have_time) {
        uint32_t elapsed = p->ticks - p->last_ticks;
        if (elapsed > 0x80000000u)
            r->flags |= HOPE_IMU_CLOCK_DISCONTINUITY;
        else if (elapsed < 300 || elapsed > 500)
            r->flags |= HOPE_IMU_PAIRING_GAP;
    }
    for (i = 0; i < 3; ++i) {
        r->accel[i] = p->accel[i];
        r->gyro[i] = p->gyro[i];
    }
    p->last_ticks = p->ticks;
    p->have_time = 1;
    p->emitted = 1;
    p->pending_flags = 0;
    return 1;
}
