#include "hope_imu_device.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

struct fake {
    uint8_t regs[256];
    uint8_t fifo[64][7];
    uint8_t frames[64][16];
    uint32_t now;
    unsigned head, tail, sent, writes;
    unsigned refuse_data;
    int fail_write;
    int fail_write_once;
    int fail_read;
};

static int read_sensor(void *user, uint8_t reg, uint8_t *data, unsigned count)
{
    struct fake *f = user;
    unsigned i;
    if (f->fail_read == reg)
        return 0;
    if (reg == 0x3a && count == 2) {
        unsigned n = f->tail - f->head;
        data[0] = (uint8_t)n;
        data[1] = (uint8_t)(n >> 8);
    } else if (reg == 0x78 && count == 7) {
        assert(f->head < f->tail);
        memcpy(data, f->fifo[f->head++], 7);
    } else {
        for (i = 0; i < count; ++i)
            data[i] = f->regs[(uint8_t)(reg + i)];
    }
    return 1;
}

static int write_sensor(void *user, uint8_t reg, uint8_t value)
{
    struct fake *f = user;
    ++f->writes;
    if (f->fail_write == reg) {
        if (f->fail_write_once)
            f->fail_write = -1;
        return 0;
    }
    f->regs[reg] = value;
    if (reg == 0x0a && value == 0)
        f->head = f->tail = 0;
    return 1;
}

static uint32_t now_ms(void *user)
{
    return ((struct fake *)user)->now;
}

static int send_frames(void *user, const uint8_t *frames, unsigned count)
{
    struct fake *f = user;
    unsigned i;
    assert(count == 1 || count == 2);
    if (count == 2 && f->refuse_data) {
        --f->refuse_data;
        return 0;
    }
    for (i = 0; i < count; ++i)
        memcpy(f->frames[f->sent++], frames + i * 16, 16);
    return 1;
}

static uint8_t tag(unsigned sensor, unsigned slot)
{
    uint8_t t = (uint8_t)((sensor << 3) | ((slot & 3) << 1));
    uint8_t bits = t, parity = 0;
    while (bits) { parity ^= bits & 1u; bits >>= 1; }
    return t | parity;
}

static void slot(struct fake *f, unsigned n, uint32_t ticks)
{
    uint8_t *g = f->fifo[f->tail++];
    uint8_t *a = f->fifo[f->tail++];
    uint8_t *t = f->fifo[f->tail++];
    memset(g, 0, 7); memset(a, 0, 7); memset(t, 0, 7);
    g[0] = tag(1, n); g[1] = 0xff; g[2] = 0xff;
    a[0] = tag(2, n); a[1] = 0; a[2] = 0x10;
    t[0] = tag(4, n);
    t[1] = (uint8_t)ticks; t[2] = (uint8_t)(ticks >> 8);
    t[3] = (uint8_t)(ticks >> 16); t[4] = (uint8_t)(ticks >> 24);
    t[6] = 0x44;
}

int main(void)
{
    struct fake f;
    struct hope_imu_device d;
    struct hope_imu_port p = {&f, read_sensor, write_sensor, now_ms, send_frames};
    uint8_t original[256];
    memset(&f, 0, sizeof(f));
    f.fail_write = -1;
    f.fail_read = -1;
    f.regs[0x0f] = 0x6c;
    f.regs[0x09] = 4; f.regs[0x0a] = 6; f.regs[0x0d] = 0x40;
    f.regs[0x10] = 0x4c; f.regs[0x12] = 0x04; f.regs[0x14] = 0x80;
    memcpy(original, f.regs, sizeof(original));
    hope_imu_device_init(&d);
    assert(hope_imu_device_start(&d, &p));
    assert(f.regs[0x11] == 0x4c && f.regs[0x09] == 0x44);
    assert(f.regs[0x0d] == 0 && f.regs[0x14] == 0);
    assert(hope_imu_device_poll(&d, &p));
    assert(f.sent == 0); /* no transient or fabricated gyro before settle */
    f.now = 200;
    assert(hope_imu_device_poll(&d, &p));
    assert(f.sent == 1 && f.frames[0][0] == 0xd1);
    assert(f.frames[0][14] == 7);
    assert(f.regs[0x0a] == 0x46 && f.regs[0x42] == 0xaa);
    slot(&f, 0, 1000);
    assert(hope_imu_device_poll(&d, &p));
    assert(f.sent == 3 && f.frames[1][0] == 0xd0 && f.frames[2][1] == 0x11);
    assert(f.frames[1][6] == 0xe8 && f.frames[1][7] == 3);
    f.refuse_data = 1;
    slot(&f, 1, 1385);
    assert(hope_imu_device_poll(&d, &p));
    assert(f.sent == 3);
    slot(&f, 2, 1770);
    assert(hope_imu_device_poll(&d, &p));
    assert(f.sent == 5 && (f.frames[3][14] & HOPE_IMU_TX_DROP));
    assert(f.frames[3][2] == 2); /* dropped record's sequence is not reused */
    f.regs[0x11] = 0; /* external configuration changes cannot produce good gyro */
    assert(!hope_imu_device_poll(&d, &p));
    assert(d.parser.pending_flags & HOPE_IMU_CONFIG_CHANGED);
    f.fail_write = 0x10;
    assert(!hope_imu_device_stop(&d, &p));
    assert(d.active && d.restore_pending);
    f.fail_write = -1;
    assert(hope_imu_device_stop(&d, &p));
    assert(!d.active && !d.restore_pending);
    original[0x42] = 0xaa; /* hardware timestamp reset is an intentional effect */
    assert(memcmp(original, f.regs, sizeof(original)) == 0);
    f.regs[0x0f] = 0x44;
    f.writes = 0;
    assert(!hope_imu_device_start(&d, &p));
    assert(f.writes == 0 && !d.active); /* alternate acceleration-only part */
    f.regs[0x0f] = 0x6c;
    memcpy(original, f.regs, sizeof(original));
    f.fail_write = 0x11;
    f.fail_write_once = 1;
    assert(!hope_imu_device_start(&d, &p));
    assert(!d.active && !d.restore_pending);
    assert(memcmp(original, f.regs, sizeof(original)) == 0);
    f.fail_read = 0x10;
    f.writes = 0;
    assert(!hope_imu_device_start(&d, &p));
    assert(f.writes == 0 && !d.active);
    puts("HOPE acquisition: gyro setup/readback, warmup, hardware time, TX loss, restoration and unsupported hardware pass");
    return 0;
}
