# reglab

live: https://ibrahim31205.github.io/reglab/

A small bare-metal 8-bit MCU workbench and 4-channel logic analyzer built in plain HTML/CSS/JS. Made this to mess around with register-level GPIO, Timer0 PWM, external interrupts, UART, and I2C timing diagrams in the browser without needing a board plugged in.

## what's in it

- **register bank:** live 8-bit registers (`DDRB`, `PORTB`, `PIND`, `TCCR0`, `OCR0A`, `SREG`, `EIMSK`, `ADCH/L`, `UDR0`). Any writable bit can be flipped mid-run. Leaving `DDRB` cleared puts the corresponding LED in Hi-Z.
- **firmware editor:** runs a C-style subset (`setup`, `loop`, `ISR(INT0_vect)`, bitwise register ops, `adc_read`, `uart_tx`, `i2c_read`/`i2c_write`, `delay_ms`).
- **peripherals:** 8 Port B LEDs, tactile `INT0`/`BTN1` pushbuttons, a Timer0 PWM motor view, 10-bit ADC slider, and a virtual I2C temperature sensor at address `0x76`.
- **logic analyzer:** 4-channel scrolling trace with real 8N1 UART and `SCL`/`SDA` I2C protocol decoding (`S`, `ADDR+R/W`, `ACK/NACK`, `DATA`, `P`) plus a single-shot bus trigger (`trig: bus`) to freeze frames for inspection.

## quick things to try
- On preset `01`, drag the `ADC0 pot` slider to watch the PWM duty cycle and motor RPM change, then hit `INT0 (PD2)` to trigger the interrupt. Try clearing bit 7 (`I`) in `SREG` and pressing `INT0` again.
- Switch to preset `02` (`i2c sensor`), slide the temperature past 60°C for the PB7 alarm, and click `trig: bus` on the logic analyzer to capture and inspect a full `0x76` I2C read transaction.

## maybe later
- SPI mode (CPOL/CPHA) on the logic analyzer
- Timer1 16-bit CTC interrupt mode
- export captured waveform buffer as CSV
