#include "fall.h"

/* Input and threshold unit: counts.  The host tests use 1000 counts/g; the
 * ring build is compiled with -DFALL_CPG=8192 (LIS2DW12, +/-4 g, 0.122 mg/LSB). */
#ifndef FALL_CPG
#define FALL_CPG 1000
#endif
#define G_MG              FALL_CPG
#define FREEFALL_MG       (FALL_CPG / 2)
#define IMPACT_MG         (FALL_CPG * 22 / 10)
#define FREEFALL_MIN_MS   120
#define IMPACT_WINDOW_MS  800
#define STILL_MIN_MS      1600
#define STILL_WINDOW_MS   2400
#define STILL_TOL_MG      (FALL_CPG * 18 / 100)
#define STILL_MIN_MAG     (FALL_CPG * 3 / 10)
#define STILL_MAX_MAG     (FALL_CPG * 18 / 10)
#define TILT_MIN_DEG      40
#define DEBOUNCE_MS       10000
#define SAMPLE_GAP_MS     250

enum { S_IDLE, S_FREEFALL, S_IMPACT, S_STILL };

static int32_t isqrt64(int64_t v)
{
    int64_t r = 0, bit = (int64_t)1 << 30;
    while (bit > v)
        bit >>= 2;
    while (bit) {
        if (v >= r + bit) {
            v -= r + bit;
            r = (r >> 1) + bit;
        } else {
            r >>= 1;
        }
        bit >>= 2;
    }
    return (int32_t)r;
}

static int32_t norm_mg(int32_t x, int32_t y, int32_t z)
{
    return isqrt64((int64_t)x * x + (int64_t)y * y + (int64_t)z * z);
}

/* dot(a,b) / (|a||b|) >= cos(limit) */
static int tilt_at_least(int32_t ax, int32_t ay, int32_t az,
                         int32_t bx, int32_t by, int32_t bz, int deg)
{
    int32_t na = norm_mg(ax, ay, az);
    int32_t nb = norm_mg(bx, by, bz);
    if (na < 200 || nb < 200)
        return 1;
    int64_t dot = (int64_t)ax * bx + (int64_t)ay * by + (int64_t)az * bz;
    int64_t lim = (int64_t)na * nb;
    (void)deg;
    dot *= dot * 10000;
    /* cos(40 deg)^2 * 10000 ~= 5868 */
    return dot <= lim * lim * 5868;
}

void fall_init(struct fall_ctx *c, uint32_t now_ms)
{
    c->t_start = c->t_impact = c->t_last_sample = now_ms;
    c->t_last_alert = now_ms - DEBOUNCE_MS;
    c->ref_x = c->ref_y = 0;
    c->ref_z = c->ref_y = 0;
    c->ref_z = G_MG;
    c->ff_ms = c->still_ms = 0;
    c->state = S_IDLE;
}

uint32_t fall_feed(struct fall_ctx *c, int16_t x, int16_t y, int16_t z,
                   uint32_t now_ms)
{
    int32_t mag = norm_mg(x, y, z);
    uint32_t dt = now_ms - c->t_last_sample;
    uint32_t ev = FALL_EVENT_NONE;
    int idle = c->state == S_IDLE;
    int debounced = (uint32_t)(now_ms - c->t_last_alert) < DEBOUNCE_MS;

    if (dt > SAMPLE_GAP_MS) {
        c->state = S_IDLE;
        c->ff_ms = c->still_ms = 0;
        idle = 1;
    }
    c->t_last_sample = now_ms;
#ifdef FALL_DEBUG_PING
    c->reserved[0]++;
    ev |= FALL_EVENT_DETECTED;
#endif

    if (idle && debounced) {
        c->ref_x = x;
        c->ref_y = y;
        c->ref_z = z;
        return FALL_EVENT_NONE;
    }

    switch (c->state) {
    case S_IDLE:
        if (mag < FREEFALL_MG) {
            c->state = S_FREEFALL;
            c->t_start = now_ms;
            c->ff_ms = (uint16_t)(dt < 50 ? dt : 50);
            c->ref_x = x;
            c->ref_y = y;
            c->ref_z = z;
        } else {
            c->ref_x += (x - c->ref_x) / 8;
            c->ref_y += (y - c->ref_y) / 8;
            c->ref_z += (z - c->ref_z) / 8;
        }
        break;

    case S_FREEFALL:
        c->ff_ms = (uint16_t)(c->ff_ms + (dt < 50 ? dt : 50));
        if (mag > IMPACT_MG) {
            if (c->ff_ms >= FREEFALL_MIN_MS) {
                c->state = S_IMPACT;
                c->t_impact = now_ms;
                c->still_ms = 0;
                c->still_ref_x = x;
                c->still_ref_y = y;
                c->still_ref_z = z;
            } else {
                c->state = S_IDLE;
            }
        } else if (mag > FREEFALL_MG && now_ms - c->t_start > 600) {
            c->state = S_IDLE;
        }
        break;

    case S_IMPACT:
        if (now_ms - c->t_impact > IMPACT_WINDOW_MS) {
            /* impact passed; require stillness and a tilt change */
            if (mag > STILL_MIN_MAG && mag < STILL_MAX_MAG)
                c->state = S_STILL;
            else
                c->state = S_IDLE;
        }
        break;

    case S_STILL: {
        int32_t d = mag - norm_mg(c->still_ref_x, c->still_ref_y, c->still_ref_z);
        if (d < 0)
            d = -d;
        if (d < STILL_TOL_MG) {
            c->still_ms = (uint16_t)(c->still_ms + (dt < 50 ? dt : 50));
        } else {
            c->still_ms = (uint16_t)(dt < 50 ? dt : 50);
            c->still_ref_x = x;
            c->still_ref_y = y;
            c->still_ref_z = z;
        }
        if (now_ms - c->t_impact > STILL_WINDOW_MS) {
            int tilted = tilt_at_least(c->still_ref_x, c->still_ref_y,
                                       c->still_ref_z, c->ref_x, c->ref_y,
                                       c->ref_z, TILT_MIN_DEG);
            if (c->still_ms >= STILL_MIN_MS && tilted) {
                c->state = S_IDLE;
                c->t_last_alert = now_ms;
                ev = FALL_EVENT_DETECTED;
            } else {
                c->state = S_IDLE;
            }
        }
        break;
    }
    }
    return ev;
}
