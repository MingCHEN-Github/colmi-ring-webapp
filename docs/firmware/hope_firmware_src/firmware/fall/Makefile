CC ?= cc
CFLAGS ?= -O2 -Wall -Wextra -std=c11

all: fall_test

fall_test: fall.c fall_test.c fall.h
	$(CC) $(CFLAGS) -o $@ fall.c fall_test.c

run: fall_test
	./fall_test

clean:
	rm -f fall_test *.o *.elf *.bin

.PHONY: all run clean
