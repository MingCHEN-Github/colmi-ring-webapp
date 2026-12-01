#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "fall.h"

static int feed(struct fall_ctx *c, uint32_t *t, int ms, int x, int y, int z)
{
    int hits = 0;
    for (int i = 0; i < ms / 20; i++) {
        *t += 20;
        hits |= (int)fall_feed(c, (int16_t)x, (int16_t)y, (int16_t)z, *t);
    }
    return hits;
}

int main(void)
{
    struct fall_ctx c;
    uint32_t t = 1000;

    /* 1. A fall: idle, free fall, impact, still but rotated. */
    fall_init(&c, t);
    assert(feed(&c, &t, 1000, 0, 0, 1000) == 0);       /* standing */
    assert(feed(&c, &t, 200, 0, 0, 200) == 0);         /* free fall */
    assert(feed(&c, &t, 400, 0, 0, 3400) == 0);        /* impact + ring */
    int ev = feed(&c, &t, 2400, 1000, 0, 100);         /* lying still */
    assert(ev & FALL_EVENT_DETECTED);

    /* 2. Debounce: a second fall within 10 s is ignored. */
    assert(feed(&c, &t, 200, 0, 0, 200) == 0);
    assert(feed(&c, &t, 200, 0, 0, 3400) == 0);
    ev = feed(&c, &t, 2400, 1000, 0, 100);
    assert((ev & FALL_EVENT_DETECTED) == 0);

    /* 3. Walking: repeated 1.6 g bumps do not trigger. */
    fall_init(&c, t);
    for (int i = 0; i < 100; i++)
        assert(feed(&c, &t, 100, 0, 0, 1600) == 0);

    /* 4. Impact without free fall does not trigger. */
    fall_init(&c, t);
    assert(feed(&c, &t, 20, 0, 0, 3500) == 0);
    assert(feed(&c, &t, 2400, 1000, 0, 100) == 0);

    /* 5. Free fall, impact, then the wearer keeps moving: no alert. */
    fall_init(&c, t);
    assert(feed(&c, &t, 200, 0, 0, 200) == 0);
    assert(feed(&c, &t, 200, 0, 0, 3400) == 0);
    ev = feed(&c, &t, 2400, 0, 0, 250);               /* no tilt, bouncing */
    assert((ev & FALL_EVENT_DETECTED) == 0);

    /* 6. A gap in samples resets the machine. */
    fall_init(&c, t);
    assert(feed(&c, &t, 200, 0, 0, 200) == 0);
    t += 2000;
    assert(feed(&c, &t, 200, 0, 0, 3400) == 0);
    ev = feed(&c, &t, 2400, 1000, 0, 100);
    assert((ev & FALL_EVENT_DETECTED) == 0);

    puts("fall detector tests passed");
    return 0;
}
