window.RegLab = window.RegLab || {};

window.RegLab.REG_DEFS = [
  { name: 'DDRB',  addr: '0x04', bits: ['7','6','5','4','3','2','1','0'], desc: 'port b direction (1=output, 0=Hi-Z)' },
  { name: 'PORTB', addr: '0x05', bits: ['7','6','5','4','3','2','1','0'], desc: 'port b output latch' },
  { name: 'PIND',  addr: '0x09', bits: ['-','-','-','-','B1','I0','-','-'], desc: 'port d input pins (PD2=INT0, PD3=BTN1)' },
  { name: 'TCCR0', addr: '0x24', bits: ['-','-','-','-','PWM','C2','C1','C0'], desc: 'timer0 control (bit3=PWM, bits2:0=prescaler)' },
  { name: 'OCR0A', addr: '0x27', bits: ['7','6','5','4','3','2','1','0'], desc: 'timer0 compare match (pwm duty 0..255)' },
  { name: 'SREG',  addr: '0x3F', bits: ['I','T','H','S','V','N','Z','C'], desc: 'status register (bit7=global interrupt enable)' },
  { name: 'EIMSK', addr: '0x1D', bits: ['-','-','-','-','-','-','I1','I0'], desc: 'external interrupt mask (INT1, INT0)' },
  { name: 'ADCH',  addr: '0x79', bits: ['-','-','-','-','-','-','9','8'], desc: '10-bit adc result high bits', ro: true },
  { name: 'ADCL',  addr: '0x78', bits: ['7','6','5','4','3','2','1','0'], desc: '10-bit adc result low bits', ro: true },
  { name: 'UDR0',  addr: '0xC6', bits: ['7','6','5','4','3','2','1','0'], desc: 'uart0 data register' }
];

window.RegLab.MCU = (() => {
  const PRESCALERS = [0, 1, 8, 64, 256, 1024, 1024, 1024];

  const regs = {
    DDRB: 0, PORTB: 0, PIND: 0,
    TCCR0: 0, OCR0A: 0,
    SREG: 0, EIMSK: 0,
    ADMUX: 0, ADCH: 0, ADCL: 0,
    UDR0: 0
  };

  let analog = [560, 36]; // [0]: ADC0 pot (0..1023), [1]: virtual temp C (15..85)
  let i2cSensorRegs = { 0xD0: 0x60, 0xF4: 0x27 }; // virtual 0x76 chip ID & ctrl
  let running = false;
  let runToken = 0;
  let startMs = 0;
  let isrCount = 0;
  let handlers = { setup: null, loop: null, isr0: null, isr1: null };
  let hooks = { onUart: null, onI2c: null, onIrq: null, onError: null, onState: null };

  function transpile(src) {
    const types = '(?:uint8_t|uint16_t|uint32_t|int8_t|int16_t|int32_t|int|float|double|bool|char)';
    return src
      .replace(/\bISR\s*\(\s*INT0_vect\s*\)/g, 'function ISR_INT0()')
      .replace(/\bISR\s*\(\s*INT1_vect\s*\)/g, 'function ISR_INT1()')
      .replace(/\bvoid\s+setup\s*\(\s*(?:void)?\s*\)/g, 'async function setup()')
      .replace(/\bvoid\s+loop\s*\(\s*(?:void)?\s*\)/g, 'async function loop()')
      .replace(/\bvoid\s+(ISR_INT[01])\s*\(\s*(?:void)?\s*\)/g, 'function $1()')
      .replace(new RegExp(`\\b(?:void|${types})\\s+([a-zA-Z_]\\w*)\\s*\\(([^)]*)\\)\\s*\\{`, 'g'), (_, fn, args) => {
        const clean = args.replace(new RegExp(`\\b${types}\\s+`, 'g'), '').replace(/^\s*void\s*$/, '');
        return `function ${fn}(${clean}) {`;
      })
      .replace(new RegExp(`\\b(?:static\\s+|volatile\\s+)?${types}\\s+`, 'g'), 'let ')
      .replace(/\bdelay_ms\s*\(/g, 'await __delay(');
  }

  function makeEnv(token) {
    const env = {
      __delay(ms) {
        return new Promise((resolve, reject) => {
          const id = setTimeout(() => {
            if (token !== runToken) reject('__STOP__');
            else resolve();
          }, Math.max(10, ms));
          if (token !== runToken) { clearTimeout(id); reject('__STOP__'); }
        });
      },
      millis() {
        return Math.floor(performance.now() - startMs);
      },
      adc_read(ch) {
        regs.ADMUX = ch & 0x07;
        const val = ch === 0
          ? Math.max(0, Math.min(1023, Math.round(analog[0])))
          : Math.max(0, Math.min(1023, Math.round((analog[1] / 100) * 1023)));
        regs.ADCL = val & 0xFF;
        regs.ADCH = (val >> 8) & 0x03;
        return val;
      },
      uart_tx(byte) {
        const b = byte & 0xFF;
        regs.UDR0 = b;
        if (hooks.onUart) hooks.onUart(b);
      },
      uart_print(str) {
        const s = String(str);
        for (let i = 0; i < s.length; i++) env.uart_tx(s.charCodeAt(i));
      },
      i2c_read(addr, reg) {
        const a = addr & 0x7F;
        const r = reg & 0xFF;
        const ack = a === 0x76;
        let val = 0xFF;
        if (ack) {
          val = r === 0xFA ? (Math.round(analog[1]) & 0xFF) : (i2cSensorRegs[r] ?? 0x00);
        }
        if (hooks.onI2c) hooks.onI2c({ type: 'read', addr: a, reg: r, val, ack });
        return val;
      },
      i2c_write(addr, reg, val) {
        const a = addr & 0x7F;
        const r = reg & 0xFF;
        const v = val & 0xFF;
        const ack = a === 0x76;
        if (ack) i2cSensorRegs[r] = v;
        if (hooks.onI2c) hooks.onI2c({ type: 'write', addr: a, reg: r, val: v, ack });
        return ack ? 1 : 0;
      }
    };

    for (const key of Object.keys(regs)) {
      Object.defineProperty(env, key, {
        get() { return regs[key]; },
        set(v) {
          regs[key] = v & 0xFF;
          if (key === 'UDR0' && hooks.onUart) hooks.onUart(regs.UDR0);
        }
      });
    }
    return env;
  }

  function resetRegs() {
    for (const k of Object.keys(regs)) regs[k] = 0;
    isrCount = 0;
  }

  function stop() {
    runToken++;
    running = false;
    if (hooks.onState) hooks.onState();
  }

  async function start(sourceCode) {
    stop();
    resetRegs();
    const myToken = ++runToken;
    const js = transpile(sourceCode);
    const env = makeEnv(myToken);

    try {
      const factory = new Function('__hw', `
        with (__hw) {
          ${js}
          return {
            setup: typeof setup === 'function' ? setup : null,
            loop:  typeof loop === 'function' ? loop : null,
            isr0:  typeof ISR_INT0 === 'function' ? ISR_INT0 : null,
            isr1:  typeof ISR_INT1 === 'function' ? ISR_INT1 : null
          };
        }
      `);
      handlers = factory(env);
    } catch (err) {
      if (hooks.onError) hooks.onError(err.message);
      return false;
    }

    running = true;
    startMs = performance.now();
    if (hooks.onState) hooks.onState();

    try {
      if (handlers.setup) await handlers.setup();
      while (myToken === runToken && running) {
        if (handlers.loop) await handlers.loop();
        await env.__delay(24);
      }
    } catch (err) {
      if (err !== '__STOP__' && hooks.onError) hooks.onError(String(err));
    }
    return true;
  }

  function setPinD(bit, level) {
    const prev = (regs.PIND >> bit) & 1;
    if (level) regs.PIND |= (1 << bit);
    else regs.PIND &= ~(1 << bit);

    // Rising-edge external interrupt check for PD2 (INT0) and PD3 (INT1)
    if (!prev && level && (bit === 2 || bit === 3)) {
      const irqNum = bit - 2;
      const globalEn = (regs.SREG & 0x80) !== 0;
      const maskEn = (regs.EIMSK & (1 << irqNum)) !== 0;
      if (globalEn && maskEn) {
        const fn = irqNum === 0 ? handlers.isr0 : handlers.isr1;
        if (fn && running) {
          isrCount++;
          try { fn(); } catch (err) { if (hooks.onError) hooks.onError(String(err)); }
          if (hooks.onIrq) hooks.onIrq(irqNum, true);
        }
      } else if (hooks.onIrq) {
        hooks.onIrq(irqNum, false);
      }
    }
  }

  function getPwmInfo() {
    const cs = regs.TCCR0 & 0x07;
    const pwmEn = (regs.TCCR0 & 0x08) !== 0 && cs > 0;
    const prescaler = PRESCALERS[cs] || 0;
    const duty = pwmEn ? regs.OCR0A / 255 : 0;
    const freqHz = pwmEn ? Math.round(16000000 / (prescaler * 256)) : 0;
    return { enabled: pwmEn, cs, prescaler, duty, freqHz };
  }

  return {
    regs,
    setHooks(h) { hooks = { ...hooks, ...h }; },
    setAnalog(ch, v) { analog[ch] = v; },
    setPinD,
    toggleBit(name, bit) { regs[name] ^= (1 << bit); },
    getPwmInfo,
    isRunning: () => running,
    getIsrCount: () => isrCount,
    start,
    stop,
    reset() { stop(); resetRegs(); }
  };
})();