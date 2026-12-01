#include "hope_imu_device.h"

/* ST LSM6DSO-compatible user-bank register map, gated by WHO_AM_I0x6c.
 * Readback is mandatory. This is not a claim that0x6c uniquely identifies a
 * part number; board/sensor confirmation remains part of candidate validation. */
static const uint8_t saved_registers[13] = {
    0x09, 0x0a, 0x0d, 0x0e, 0x10, 0x11, 0x12,
    0x14, 0x15, 0x16, 0x19, 0x5e, 0x5f
};

static int write_reg(const struct hope_imu_port *p, uint8_t reg, uint8_t value)
{
    return p->write(p->user, reg, value);
}

void hope_imu_device_init(struct hope_imu_device *d)
{
    uint8_t *bytes = (uint8_t *)d;
    unsigned i;
    for (i = 0; i < sizeof(*d); ++i)
        bytes[i] = 0;
    hope_imu_parser_init(&d->parser);
}

static int config_readback(struct hope_imu_device *d,
                            const struct hope_imu_port *p)
{
    uint8_t *values = &d->metadata.ctrl1_xl;
    static const uint8_t regs[5] = {0x10, 0x11, 0x09, 0x0a, 0x19};
    unsigned i;
    for (i = 0; i < 5; ++i)
        if (!p->read(p->user, regs[i], values + i, 1))
            return 0;
    return values[0] == 0x4c && values[1] == 0x4c &&
           values[2] == 0x44 && values[3] == 0x46 && (values[4] & 0x20);
}

int hope_imu_device_start(struct hope_imu_device *d,
                          const struct hope_imu_port *p)
{
    unsigned i;
    if (d->active)
        return !d->restore_pending;
    hope_imu_device_init(d);
    if (!p->read(p->user, 0x0f, &d->metadata.who_am_i, 1) ||
        d->metadata.who_am_i != 0x6c)
        return 0;
    for (i = 0; i < 13; ++i)
        if (!p->read(p->user, saved_registers[i], d->saved + i, 1))
            return 0;
    /* The RF20 binding reuses the old, otherwise inactive gyro buffer. Refuse
     * to take it over if an unexpected caller already enabled the gyro path. */
    if ((d->saved[0] & 0xf0u) || (d->saved[5] & 0xf0u))
        return 0;
    d->have_snapshot = 1;
    d->active = 1;
    d->restore_pending = 1;
    /* Disable vendor interrupt routes while this exclusive raw mode owns the
     * sensor. Existing settings are restored on stop, rather than guessed. */
    if (!write_reg(p, 0x0a, 0) || !write_reg(p, 0x0d, 0) ||
        !write_reg(p, 0x0e, 0) || !write_reg(p, 0x5e, 0) ||
        !write_reg(p, 0x5f, 0) ||
        !write_reg(p, 0x12, (uint8_t)((d->saved[6] | 0x44u) & 0xfeu)) ||
        !write_reg(p, 0x14, (uint8_t)(d->saved[7] & 0x7fu)) ||
        !write_reg(p, 0x15, (uint8_t)(d->saved[8] & 0xefu)) ||
        !write_reg(p, 0x16, (uint8_t)(d->saved[9] & 0x7fu)) ||
        !write_reg(p, 0x19, (uint8_t)(d->saved[10] | 0x20u)) ||
        !write_reg(p, 0x10, 0x4c) || !write_reg(p, 0x11, 0x4c) ||
        !write_reg(p, 0x09, 0x44)) {
        hope_imu_device_stop(d, p);
        return 0;
    }
    d->started_ms = p->millis(p->user);
    d->restore_pending = 0;
    return 1;
}

int hope_imu_device_stop(struct hope_imu_device *d,
                         const struct hope_imu_port *p)
{
    unsigned i;
    int ok = 1;
    if (!d->active)
        return 1;
    d->restore_pending = 1;
    /* Bypass first so no partly reconfigured samples can be mistaken for raw
     * mode output. Restore FIFO_CTRL4 last, after the sensor configuration. */
    if (!write_reg(p, 0x0a, 0))
        ok = 0;
    if (d->have_snapshot) {
        for (i = 0; i < 13; ++i)
            if (saved_registers[i] != 0x0a &&
                !write_reg(p, saved_registers[i], d->saved[i]))
                ok = 0;
        if (!write_reg(p, 0x0a, d->saved[1]))
            ok = 0;
    }
    if (ok) {
        d->active = 0;
        d->ready = 0;
        d->restore_pending = 0;
    }
    return ok;
}

int hope_imu_device_poll(struct hope_imu_device *d,
                         const struct hope_imu_port *p)
{
    uint8_t status[2];
    uint8_t fifo[7];
    uint8_t frames[32];
    unsigned count, i;
    struct hope_imu_record record;
    if (!d->active || d->restore_pending)
        return 0;
    if (!d->ready) {
        /* Gyro power-up transients are discarded, not reported as zero gyro.
         * This millis source is only a startup delay; sample time comes from
         * the sensor's hardware timestamp FIFO entry below. */
        if ((uint32_t)(p->millis(p->user) - d->started_ms) < 200)
            return 1;
        if (!write_reg(p, 0x0a, 0) || !write_reg(p, 0x42, 0xaa) ||
            !write_reg(p, 0x0a, 0x46) || !config_readback(d, p)) {
            hope_imu_parser_loss(&d->parser, HOPE_IMU_SENSOR_ERROR);
            return 0;
        }
        d->metadata.tick_ns = HOPE_IMU_TICK_NS;
        d->metadata.odr_hz = 104;
        d->metadata.capabilities = 7;
        d->ready = 1;
    }
    if (!config_readback(d, p)) {
        hope_imu_parser_loss(&d->parser,
                             HOPE_IMU_SENSOR_ERROR | HOPE_IMU_CONFIG_CHANGED);
        return 0;
    }
    if (!d->metadata_sent) {
        hope_imu_encode_metadata(&d->metadata, frames);
        if (!p->send_frames(p->user, frames, 1))
            return 1;
        d->metadata_sent = 1;
    }
    if (!p->read(p->user, 0x3a, status, 2)) {
        hope_imu_parser_loss(&d->parser, HOPE_IMU_SENSOR_ERROR);
        return 0;
    }
    if (status[1] & 0x40)
        hope_imu_parser_loss(&d->parser, HOPE_IMU_FIFO_OVERRUN);
    count = (unsigned)status[0] | ((unsigned)(status[1] & 3u) << 8);
    /* A bounded drain lets normal BLE work run between bursts. Leave excess
     * FIFO words for the next poll; never silently replace them with zeros. */
    if (count > 64)
        count = 64;
    for (i = 0; i < count; ++i) {
        if (!p->read(p->user, 0x78, fifo, 7)) {
            hope_imu_parser_loss(&d->parser, HOPE_IMU_SENSOR_ERROR);
            return 0;
        }
        if (hope_imu_parser_feed(&d->parser, fifo[0], fifo + 1, &record)) {
            hope_imu_encode_record(&record, frames, frames + 16);
            if (!p->send_frames(p->user, frames, 2))
                d->parser.pending_flags |= HOPE_IMU_TX_DROP;
        }
    }
    return 1;
}
