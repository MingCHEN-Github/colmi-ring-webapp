#include "hope_imu_device.h"

/* This binding is valid only for exact SHA256
 * 204b0b8cf9eb75a1c350cae6cd3ce35b4ad6dd74dee2774251e08cb7932873ec.
 * The builder must verify every displaced instruction before installing it.
 * No private key, bootloader operation, or DFU command is part of this module. */
#define RUNTIME_MAGIC 0x494d5531u
#define RUNTIME_ADDRESS 0x2001324cu
#define MODE_ADDRESS 0x200122dfu
#define SENSOR_STATE_ADDRESS 0x2001304eu
#define BROKER_ADDRESS 0x200156fdu
#define OWNER_BIT 2u
#define BUSY_UNIT 4u
#define BUSY_MASK 0x7cu
#define RESTART_BIT 0x80u

struct runtime {
    uint32_t magic;
    struct hope_imu_device device;
};

_Static_assert(sizeof(struct runtime) <= 492, "must fit guarded old gyro buffer");

static struct runtime *runtime(void)
{
    return (struct runtime *)RUNTIME_ADDRESS;
}

static volatile uint8_t *selector(void)
{
    return (volatile uint8_t *)MODE_ADDRESS;
}

static uint32_t irq_lock(void)
{
    uint32_t key;
    __asm__ volatile("mrs %0, primask\n cpsid i" : "=r"(key) : : "memory");
    return key;
}

static void irq_unlock(uint32_t key)
{
    __asm__ volatile("msr primask, %0" : : "r"(key) : "memory");
}

static volatile uint8_t *broker(void)
{
    return (volatile uint8_t *)BROKER_ADDRESS;
}

static int vendor_enter(void)
{
    uint32_t key = irq_lock();
    int enter = 0;
    if (!(*broker() & OWNER_BIT) && *selector() != HOPE_IMU_SELECTOR &&
        (*broker() & BUSY_MASK) != BUSY_MASK) {
        *broker() = (uint8_t)(*broker() + BUSY_UNIT);
        enter = 1;
    }
    irq_unlock(key);
    return enter;
}

static void vendor_leave(void)
{
    uint32_t key = irq_lock();
    *broker() = (uint8_t)(*broker() - BUSY_UNIT);
    irq_unlock(key);
}

static int acquire_sensor(void)
{
    uint32_t key = irq_lock();
    int acquired = 0;
    if (!(*broker() & BUSY_MASK) && !(*broker() & OWNER_BIT) &&
        *selector() == HOPE_IMU_SELECTOR) {
        *broker() |= OWNER_BIT;
        acquired = 1;
    }
    irq_unlock(key);
    return acquired;
}

static void release_sensor(void)
{
    uint32_t key = irq_lock();
    *broker() &= (uint8_t)~(3u | RESTART_BIT);
    irq_unlock(key);
}

/* Replaces the old collector's plain flag=1 store. The only old consumer of
 * this byte is that store; bit0 retains its old meaning and broker bits survive. */
void hope_gyro_flag_store(void)
{
    uint32_t key = irq_lock();
    *broker() |= 1u;
    irq_unlock(key);
}

/* The selector alone cannot remember a stop/start command pair arriving
 * between main-loop iterations. Latch each new start while owned so the
 * device restores and begins a fresh timestamp/sequence/metadata session. */
void hope_control(const uint8_t *frame)
{
    uint32_t key = irq_lock();
    uint8_t next = *selector() == 99 ? 0 : frame[1];
    if (next == HOPE_IMU_SELECTOR && (*broker() & OWNER_BIT))
        *broker() |= RESTART_BIT;
    *selector() = next;
    irq_unlock(key);
}

static int sensor_read(void *user, uint8_t reg, uint8_t *bytes, unsigned count)
{
    typedef unsigned (*function)(unsigned, unsigned, void *, unsigned);
    (void)user;
    return ((function)0x2d541u)(0x6a, reg, bytes, count) == 0;
}

static int sensor_write(void *user, uint8_t reg, uint8_t value)
{
    typedef unsigned (*function)(unsigned, unsigned, const void *, unsigned);
    (void)user;
    return ((function)0x2d581u)(0x6a, reg, &value, 1) == 0;
}

static uint32_t clock_ms(void *user)
{
    typedef uint32_t (*function)(void);
    (void)user;
    /* 0x29c38 is RTC SECONDS. The lower wrapper here returns uptime millis.
     * This clock is used only for startup delay and the60-second failsafe. */
    return ((function)0x5604du)();
}

static int queue_frames(void *user, const uint8_t *frames, unsigned count)
{
    volatile uint16_t *queue = (volatile uint16_t *)0x20012306u;
    volatile uint8_t *data = (volatile uint8_t *)0x2001230au;
    volatile uint8_t *enabled = (volatile uint8_t *)0x200122feu;
    uint32_t irq;
    unsigned read, write, used, n, i;
    int ok = 0;
    (void)user;
    if (count == 0 || count > 2)
        return 0;
    /* Atomically reserve/copy the complete UART record. No kernel routine is
     * called while interrupts are masked. Existing297d4 uses this exact ring. */
    __asm__ volatile("mrs %0, primask\n cpsid i" : "=r"(irq) : : "memory");
    read = queue[0];
    write = queue[1];
    used = (write - read) & 127u;
    if (*enabled == 1 && 127u - used >= count) {
        for (n = 0; n < count; ++n) {
            for (i = 0; i < 16; ++i)
                data[write * 16u + i] = frames[n * 16u + i];
            write = (write + 1u) & 127u;
        }
        __asm__ volatile("dmb" : : : "memory");
        queue[1] = (uint16_t)write;
        ok = 1;
    }
    __asm__ volatile("msr primask, %0" : : "r"(irq) : "memory");
    if (ok) {
        typedef void (*wake_function)(void);
        ((wake_function)0x297bdu)();
    }
    return ok;
}

static const struct hope_imu_port port = {
    (void *)0, sensor_read, sensor_write, clock_ms, queue_frames
};

static void discard_old_sensor_buffers(void)
{
    volatile uint16_t *state = (volatile uint16_t *)SENSOR_STATE_ADDRESS;
    volatile uint16_t *gyro = (volatile uint16_t *)(SENSOR_STATE_ADDRESS + 504);
    state[5] = state[4];
    gyro[0] = gyro[1] = gyro[2] = 0;
}

/* These trampolines reproduce only the verified overwritten prologues. */
extern void hope_original_fifo(void);
extern void hope_original_gesture_start(void);
extern void hope_original_gesture_resume(void);

void hope_guard_fifo(void)
{
    if (vendor_enter()) {
        hope_original_fifo();
        vendor_leave();
    }
}

void hope_guard_gesture_start(void)
{
    if (vendor_enter()) {
        hope_original_gesture_start();
        vendor_leave();
    }
}

void hope_guard_gesture_resume(void)
{
    if (vendor_enter()) {
        hope_original_gesture_resume();
        vendor_leave();
    }
}

void hope_guard_worker(void)
{
    if (vendor_enter()) {
        typedef void (*function)(void);
        ((function)0x2d891u)();
        vendor_leave();
    }
}

static void failure_metadata(uint8_t who_am_i)
{
    struct hope_imu_metadata m;
    uint8_t *bytes = (uint8_t *)&m;
    uint8_t frame[16];
    unsigned i;
    for (i = 0; i < sizeof(m); ++i)
        bytes[i] = 0;
    m.who_am_i = who_am_i;
    m.tick_ns = HOPE_IMU_TICK_NS;
    hope_imu_encode_metadata(&m, frame);
    queue_frames((void *)0, frame, 1);
}

void hope_main(void)
{
    struct runtime *r = runtime();
    if (!(*broker() & OWNER_BIT) && *selector() == HOPE_IMU_SELECTOR) {
        uint8_t who = 0, gyro = 0, batching = 0;
        if (!acquire_sensor())
            return;
        /* The borrowed gyro buffer is not touched until exclusive ownership
         * and a disabled old gyro path are established. Its old contents may
         * be arbitrary: no runtime magic/busy byte is read from that buffer. */
        if (!sensor_read((void *)0, 0x0f, &who, 1) || who != 0x6c ||
            !sensor_read((void *)0, 0x11, &gyro, 1) ||
            !sensor_read((void *)0, 0x09, &batching, 1) ||
            (gyro & 0xf0u) || (batching & 0xf0u)) {
            failure_metadata(who);
            *selector() = 0;
            release_sensor();
            return;
        }
        r->magic = RUNTIME_MAGIC;
        hope_imu_device_init(&r->device);
        discard_old_sensor_buffers();
        if (!hope_imu_device_start(&r->device, &port)) {
            failure_metadata(r->device.metadata.who_am_i);
            *selector() = 0;
            if (!r->device.active) {
                release_sensor();
                return;
            }
        }
    }
    if (*broker() & OWNER_BIT) {
        int restart = (*broker() & RESTART_BIT) != 0;
        int expired = (uint32_t)(clock_ms((void *)0) - r->device.started_ms) >= 60000u;
        int failed = 0;
        if (*selector() == HOPE_IMU_SELECTOR && !restart && !expired)
            failed = !hope_imu_device_poll(&r->device, &port);
        if (*selector() != HOPE_IMU_SELECTOR || restart || expired || failed) {
            if (failed)
                failure_metadata(r->device.metadata.who_am_i);
            if (!restart || expired || failed)
                *selector() = 0;
            if (hope_imu_device_stop(&r->device, &port)) {
                discard_old_sensor_buffers();
                release_sensor();
            }
        }
        return;
    }
    /* Legacy mode99 and all existing sensor features keep their old worker. */
    {
        typedef void (*function)(void);
        ((function)0x2da1du)();
    }
}

/* The purported FF code cave is also an external-flash fill source. Preserve
 * the exact4096 FF bytes using small chunks from verified MCUboot-header FF
 * padding instead of reading the injected code as the old fill buffer. */
int hope_flash_ff_write(void *device, uint32_t offset,
                        const void *buffer, unsigned length)
{
    typedef int (*function)(void *, uint32_t, const void *, unsigned);
    function original_write = (function)0x5a545u;
    unsigned remaining = length;
    if ((uintptr_t)buffer != 0x7d80cu || length != 4096)
        return original_write(device, offset, buffer, length);
    while (remaining) {
        unsigned part = remaining > 256 ? 256 : remaining;
        int result = original_write(device, offset, (const void *)0x10020u, part);
        if (result)
            return result;
        offset += part;
        remaining -= part;
    }
    return 0;
}
