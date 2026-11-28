window.RegLab = window.RegLab || {};

window.RegLab.Analyzer = (() => {
  const FONT = 'IBM Plex Mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const BUF = 440;
  const BIT_W = 5;

  let canvas, wrap, ctx;
  let width = 800, height = 220;
  let mode = 'mcu';
  let held = false;
  let armed = false;
  let trigCountdown = -1;
  let sampleIdx = 0;
  let pwmPhase = 0;

  const sig = {
    pwm:  new Uint8Array(BUF),
    pb0:  new Uint8Array(BUF),
    int0: new Uint8Array(BUF),
    tx:   new Uint8Array(BUF).fill(1),
    scl:  new Uint8Array(BUF).fill(1),
    sda:  new Uint8Array(BUF).fill(1)
  };

  let uartQueue = [];
  let i2cQueue = [];
  let uartTags = [];
  let i2cTags = [];

  function init(canvasEl, wrapEl) {
    canvas = canvasEl;
    wrap = wrapEl;
    ctx = canvas.getContext('2d');
    const resize = () => {
      const r = wrap.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const dpr = window.devicePixelRatio || 1;
      width = r.width;
      height = r.height;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    new ResizeObserver(resize).observe(wrap);
    resize();
  }

  function clear() {
    sig.pwm.fill(0); sig.pb0.fill(0); sig.int0.fill(0);
    sig.tx.fill(1); sig.scl.fill(1); sig.sda.fill(1);
    uartQueue = []; i2cQueue = [];
    uartTags = []; i2cTags = [];
    trigCountdown = -1;
  }

  function pushUart(byte) {
    if (uartQueue.length > 360) return;
    const base = sampleIdx + uartQueue.length;
    const pushBit = (b) => { for (let i = 0; i < BIT_W; i++) uartQueue.push(b); };

    pushBit(0);
    for (let i = 0; i < 8; i++) pushBit((byte >> i) & 1);
    pushBit(1);
    pushBit(1);

    const ch = (byte >= 32 && byte <= 126) ? ` '${String.fromCharCode(byte)}'` : '';
    const hex = '0x' + byte.toString(16).padStart(2, '0').toUpperCase();
    uartTags.push({
      start: base,
      end: base + BIT_W * 10,
      text: `${hex}${ch}`,
      color: '#ffffff'
    });

    if (armed && mode === 'mcu' && trigCountdown < 0) trigCountdown = 150;
  }

  function pushI2c(tx) {
    if (i2cQueue.length > 420) return;
    const H = 3;
    const put = (scl, sda, n = H) => { for (let i = 0; i < n; i++) i2cQueue.push({ scl, sda }); };
    const mark = () => sampleIdx + i2cQueue.length;
    const addTag = (s, e, text, color) => i2cTags.push({ start: s, end: e, text, color });

    const clockByte = (val, ackLow, label, col) => {
      const s = mark();
      for (let b = 7; b >= 0; b--) {
        const bit = (val >> b) & 1;
        put(0, bit);
        put(1, bit);
      }
      addTag(s, mark(), label, col);
      const as = mark();
      const ackBit = ackLow ? 0 : 1;
      put(0, ackBit);
      put(1, ackBit);
      addTag(as, mark(), ackLow ? 'A' : 'N', ackLow ? '#ffffff' : '#ff5c72');
    };

    const st = mark();
    put(1, 1, 2); put(1, 0, 3); put(0, 0, 2);
    addTag(st, mark(), 'S', '#9b8cff');

    const aHex = '0x' + tx.addr.toString(16).padStart(2, '0').toUpperCase();
    const rHex = '0x' + tx.reg.toString(16).padStart(2, '0').toUpperCase();
    const vHex = '0x' + tx.val.toString(16).padStart(2, '0').toUpperCase();

    clockByte((tx.addr << 1) | 0, tx.ack, `${aHex} W`, '#ffffff');
    if (tx.ack) {
      clockByte(tx.reg, true, rHex, '#9b8cff');
      if (tx.type === 'write') {
        clockByte(tx.val, true, vHex, '#ffffff');
      } else {
        const sr = mark();
        put(0, 1, 2); put(1, 1, 2); put(1, 0, 3); put(0, 0, 2);
        addTag(sr, mark(), 'Sr', '#9b8cff');
        clockByte((tx.addr << 1) | 1, true, `${aHex} R`, '#ffffff');
        clockByte(tx.val, false, vHex, '#c7c0ff');
      }
    }

    const sp = mark();
    put(0, 0, 2); put(1, 0, 3); put(1, 1, 6);
    addTag(sp, mark(), 'P', '#8d94ad');

    if (armed && mode === 'i2c' && trigCountdown < 0) trigCountdown = 260;
  }

  function stepSample(mcu) {
    const regs = mcu.regs;
    const pwm = mcu.getPwmInfo();
    const periods = [0, 14, 24, 40, 64, 96, 96, 96];
    let pwmOut = 0;
    if (pwm.enabled) {
      const p = periods[pwm.cs] || 40;
      pwmPhase = (pwmPhase + 1) % p;
      pwmOut = (pwmPhase / p) < pwm.duty ? 1 : 0;
    }

    const pb0Out = ((regs.DDRB & 1) && (regs.PORTB & 1)) ? 1 : 0;
    const int0In = (regs.PIND >> 2) & 1;
    const txOut = uartQueue.length ? uartQueue.shift() : 1;
    const i2c = i2cQueue.length ? i2cQueue.shift() : { scl: 1, sda: 1 };

    const idx = sampleIdx % BUF;
    sig.pwm[idx] = pwmOut;
    sig.pb0[idx] = pb0Out;
    sig.int0[idx] = int0In;
    sig.tx[idx] = txOut;
    sig.scl[idx] = i2c.scl;
    sig.sda[idx] = i2c.sda;
    sampleIdx++;

    const oldest = sampleIdx - BUF - 20;
    while (uartTags.length && uartTags[0].end < oldest) uartTags.shift();
    while (i2cTags.length && i2cTags[0].end < oldest) i2cTags.shift();

    if (trigCountdown > 0) {
      trigCountdown--;
      if (trigCountdown === 0) {
        held = true;
        armed = false;
        trigCountdown = -1;
        if (window.RegLab.onTrigFire) window.RegLab.onTrigFire();
      }
    }
  }

  function drawChannel(row, count, label, arr, color, tags) {
    const leftW = width < 520 ? 82 : 108;
    const rowH = height / count;
    const y0 = row * rowH;
    const hiY = y0 + rowH * 0.38;
    const loY = y0 + rowH * 0.82;
    const plotW = width - leftW - 8;

    ctx.fillStyle = '#0d0f17';
    ctx.fillRect(0, y0, leftW, rowH);
    ctx.strokeStyle = '#1e2233';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y0 + rowH);
    ctx.lineTo(width, y0 + rowH);
    ctx.moveTo(leftW, y0);
    ctx.lineTo(leftW, y0 + rowH);
    ctx.stroke();

    ctx.fillStyle = color;
    ctx.font = `600 ${width < 520 ? 10.5 : 12}px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, 10, y0 + rowH * 0.54);

    const startSample = Math.max(0, sampleIdx - BUF);
    const n = Math.min(BUF, sampleIdx);
    if (n < 2) return;

    ctx.beginPath();
    let prevVal = arr[startSample % BUF];
    for (let i = 0; i < n; i++) {
      const v = arr[(startSample + i) % BUF];
      const x = leftW + (i / (BUF - 1)) * plotW;
      const y = v ? hiY : loY;
      if (i === 0) ctx.moveTo(x, y);
      else {
        if (v !== prevVal) ctx.lineTo(x, prevVal ? hiY : loY);
        ctx.lineTo(x, y);
      }
      prevVal = v;
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();

    if (!tags || !tags.length) return;
    ctx.font = `600 10.5px ${FONT}`;
    ctx.textAlign = 'center';
    for (const t of tags) {
      const sOff = t.start - startSample;
      const eOff = t.end - startSample;
      if (eOff < 0 || sOff > BUF) continue;
      const x1 = leftW + (Math.max(0, sOff) / (BUF - 1)) * plotW;
      const x2 = leftW + (Math.min(BUF - 1, eOff) / (BUF - 1)) * plotW;
      const bw = x2 - x1;
      if (bw < 9) continue;

      ctx.fillStyle = '#141726';
      ctx.strokeStyle = t.color;
      ctx.lineWidth = 1;
      ctx.fillRect(x1 + 1, y0 + 3, bw - 2, 16);
      ctx.strokeRect(x1 + 1, y0 + 3, bw - 2, 16);

      if (bw >= 14) {
        ctx.fillStyle = t.color;
        ctx.fillText(t.text, x1 + bw / 2, y0 + 11.5);
      }
    }
  }

  function render(mcu) {
    if (!held) {
      stepSample(mcu);
      stepSample(mcu);
    }

    ctx.fillStyle = '#030407';
    ctx.fillRect(0, 0, width, height);

    const leftW = width < 520 ? 82 : 108;
    ctx.strokeStyle = '#131622';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = leftW; x < width; x += 52) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    ctx.stroke();

    if (mode === 'mcu') {
      drawChannel(0, 4, 'OC0A PWM', sig.pwm,  '#8b7dff', null);
      drawChannel(1, 4, 'PB0 GPIO', sig.pb0,  '#ffffff', null);
      drawChannel(2, 4, 'PD2 INT0', sig.int0, '#c2b9ff', null);
      drawChannel(3, 4, 'UART TX',  sig.tx,   '#7b68ff', uartTags);
    } else {
      drawChannel(0, 4, 'I2C SCL',  sig.scl,  '#8b7dff', null);
      drawChannel(1, 4, 'I2C SDA',  sig.sda,  '#ffffff', i2cTags);
      drawChannel(2, 4, 'OC0A PWM', sig.pwm,  '#c2b9ff', null);
      drawChannel(3, 4, 'PD2 INT0', sig.int0, '#8d94ad', null);
    }
  }

  return {
    init,
    clear,
    pushUart,
    pushI2c,
    render,
    setMode(m) { mode = m; },
    isHeld: () => held,
    setHeld(v) { held = v; if (!v) armed = false; },
    armTrigger() { held = false; armed = true; trigCountdown = -1; },
    isArmed: () => armed
  };
})();
