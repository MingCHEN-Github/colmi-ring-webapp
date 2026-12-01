#include "hope_imu.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static uint16_t get16(const uint8_t *p)
{
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static uint32_t get32(const uint8_t *p)
{
    return (uint32_t)get16(p) | ((uint32_t)get16(p + 2) << 16);
}

static void check_checksum(const uint8_t *frame)
{
    unsigned i;
    uint8_t sum = 0;
    for (i = 0; i < 15; ++i)
        sum = (uint8_t)(sum + frame[i]);
    assert(sum == frame[15]);
}

static uint8_t tag(unsigned type, unsigned slot)
{
    uint8_t value = (uint8_t)((type << 3) | ((slot & 3) << 1));
    uint8_t bits = value, parity = 0;
    while (bits) { parity ^= bits & 1u; bits >>= 1; }
    return value | parity;
}

static void timestamp(uint8_t d[6], uint32_t ticks)
{
    d[0] = (uint8_t)ticks;
    d[1] = (uint8_t)(ticks >> 8);
    d[2] = (uint8_t)(ticks >> 16);
    d[3] = (uint8_t)(ticks >> 24);
    d[4] = 0;
    d[5] = 0x44;
}

static int full_slot(struct hope_imu_parser *p, unsigned slot, uint32_t ticks,
                      unsigned order, struct hope_imu_record *r)
{
    static const unsigned orders[6][3] = {
        {1,2,4},{1,4,2},{2,1,4},{2,4,1},{4,1,2},{4,2,1}
    };
    const uint8_t accel[6] = {0,0x80,0xff,0x7f,0xff,0xff};
    const uint8_t gyro[6] = {0,0,1,0,0xc7,0xcf};
    uint8_t time[6];
    unsigned i;
    int emitted = 0;
    timestamp(time, ticks);
    for (i = 0; i < 3; ++i) {
        unsigned type = orders[order % 6][i];
        const uint8_t *data = type == 1 ? gyro : type == 2 ? accel : time;
        int now = hope_imu_parser_feed(p, tag(type, slot), data, r);
        assert(now == (i == 2));
        emitted += now;
    }
    return emitted;
}

static void parser_tests(void)
{
    struct hope_imu_parser p;
    struct hope_imu_record r;
    uint8_t zero[6] = {0};
    uint8_t time[6];
    unsigned i;
    hope_imu_parser_init(&p);
    for (i = 0; i < 12; ++i) {
        assert(full_slot(&p, i & 3u, 1000 + i * 385u, i % 6, &r) == 1);
        assert(r.sequence == i);
        assert(r.timestamp_ticks == 1000 + i * 385u);
        assert(r.accel[0] == -32768 && r.accel[1] == 32767 && r.accel[2] == -1);
        assert(r.gyro[0] == 0 && r.gyro[1] == 1 && r.gyro[2] == -12345);
        assert(r.flags == (i == 0 ? HOPE_IMU_CLOCK_DISCONTINUITY : 0));
    }
    /* Clock and sequence wrap are preserved without a fabricated reset. */
    hope_imu_parser_init(&p);
    p.next_sequence = 0xffffffffu;
    assert(full_slot(&p, 0, 0xffffff00u, 0, &r));
    assert(r.sequence == 0xffffffffu);
    assert(full_slot(&p, 1, 0x81, 0, &r));
    assert(r.sequence == 0 && r.flags == 0);
    /* Missing gyro never becomes a zero vector. Nor can it survive slot wrap. */
    hope_imu_parser_init(&p);
    timestamp(time, 1000);
    assert(!hope_imu_parser_feed(&p, tag(2, 0), zero, &r));
    assert(!hope_imu_parser_feed(&p, tag(4, 0), time, &r));
    for (i = 1; i < 5; ++i) {
        timestamp(time, 1000 + i * 385u);
        assert(!hope_imu_parser_feed(&p, tag(4, i & 3u), time, &r));
    }
    assert(!hope_imu_parser_feed(&p, tag(1, 0), zero, &r));
    assert(p.next_sequence == 0);
    assert(full_slot(&p, 1, 2925, 0, &r));
    assert(r.flags & HOPE_IMU_PAIRING_GAP);
    /* An invalid tag or overrun resynchronizes at a future hardware timestamp. */
    hope_imu_parser_loss(&p, HOPE_IMU_FIFO_OVERRUN);
    assert(!hope_imu_parser_feed(&p, tag(1, 2), zero, &r));
    assert(!hope_imu_parser_feed(&p, tag(2, 2), zero, &r));
    timestamp(time, 3310);
    assert(!hope_imu_parser_feed(&p, tag(4, 2), time, &r));
    assert(full_slot(&p, 3, 3695, 0, &r));
    assert(r.flags & HOPE_IMU_FIFO_OVERRUN);
    assert(!hope_imu_parser_feed(&p, tag(2, 0) ^ 1u, zero, &r));
    timestamp(time, 4080);
    assert(!hope_imu_parser_feed(&p, tag(4, 0), time, &r));
    assert(full_slot(&p, 1, 4465, 0, &r));
    assert(r.flags & HOPE_IMU_SENSOR_ERROR);
}

int main(void)
{
    struct hope_imu_record record = {
        0xfedcba98u, 0xfffffffdu,
        {-32768, 32767, -1}, {0, 1, -12345}, 0x81a5
    };
    const struct hope_imu_metadata meta = {
        0x6c, 0x4c, 0x4c, 0x44, 0x46, 0x20,
        HOPE_IMU_TICK_NS, 104, 7
    };
    uint8_t a[16], b[16], m[16];
    memset(a, 0xaa, sizeof(a));
    memset(b, 0xaa, sizeof(b));
    hope_imu_encode_record(&record, a, b);
    assert(a[0] == 0xd0 && b[0] == 0xd0);
    assert(a[1] == 0x10 && b[1] == 0x11);
    assert(get32(a + 2) == record.sequence);
    assert(get32(b + 2) == record.sequence);
    assert(get32(a + 6) == record.timestamp_ticks);
    assert((int16_t)get16(a + 10) == -32768);
    assert((int16_t)get16(a + 12) == 32767);
    assert((int16_t)get16(b + 6) == -1);
    assert((int16_t)get16(b + 8) == 0);
    assert((int16_t)get16(b + 10) == 1);
    assert((int16_t)get16(b + 12) == -12345);
    assert(a[14] == 0xa5 && b[14] == 0x81);
    check_checksum(a);
    check_checksum(b);
    hope_imu_encode_metadata(&meta, m);
    assert(m[0] == 0xd1 && m[1] == 1 && m[2] == 0x6c);
    assert(m[3] == 0x4c && m[4] == 0x4c && m[5] == 0x44);
    assert(m[6] == 0x46 && m[7] == 0x20);
    assert(get32(m + 8) == HOPE_IMU_TICK_NS);
    assert(get16(m + 12) == 104 && m[14] == 7);
    check_checksum(m);
    parser_tests();
    puts("HOPE six-axis frame encoding: signed extremes, flags, clock and metadata pass");
    return 0;
}
