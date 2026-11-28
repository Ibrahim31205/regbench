(() => {
  const { MCU, REG_DEFS, Analyzer } = window.RegLab;

  const PRESETS = {
    'pwm-int0': `// Bare-metal PWM motor speed + external interrupt toggle
uint8_t motor_on = 1;

void setup() {
  DDRB  = 0xFF;        // PB0..PB7 outputs
  TCCR0 = 0b00001011;  // Timer0 PWM enable + /64 prescaler
  SREG  |= (1 << 7);   // Global Interrupt Enable (I-bit)
  EIMSK |= (1 << 0);   // Enable INT0 on PD2
  uart_print("BOOT OK\\n");
}

ISR(INT0_vect) {
  motor_on ^= 1;
  PORTB ^= (1 << 7);   // Status LED on PB7
  uart_print(motor_on ? "IRQ:RUN\\n" : "IRQ:STOP\\n");
}

void loop() {
  uint16_t adc = adc_read(0);            // 10-bit POT (0..1023)
  uint8_t duty = motor_on ? (adc >> 2) : 0;
  OCR0A = duty;                          // Hardware PWM compare
  uint8_t bars = (1 << (duty >> 5)) - 1; // Bargraph on PB0..PB6
  PORTB = (PORTB & 0x80) | (bars & 0x7F);
  delay_ms(80);
}`,

    'i2c-temp': `// Poll virtual I2C temp sensor (0x76) -> drive PWM cooling fan
void setup() {
  DDRB  = 0xFF;        // PB0..PB7 outputs
  TCCR0 = 0b00001011;  // Timer0 PWM enable (/64)
  SREG  |= (1 << 7);   // Enable global IRQs
  EIMSK |= (1 << 0);
  i2c_write(0x76, 0xF4, 0x27); // Init sensor normal mode
  uart_print("I2C 0x76 INIT\\n");
}

ISR(INT0_vect) {
  uart_print("MANUAL PROBE\\n");
  i2c_read(0x76, 0xD0); // Read chip ID register (0x60)
}

void loop() {
  uint8_t temp = i2c_read(0x76, 0xFA);
  uint8_t pwm = temp > 25 ? (temp - 25) * 4 : 0;
  if (pwm > 255) pwm = 255;
  OCR0A = pwm;

  // PB7 = over-temp alarm (>60C), PB0 = heartbeat
  PORTB ^= (1 << 0);
  if (temp > 60) PORTB |= (1 << 7);
  else PORTB &= ~(1 << 7);

  uart_print("T=");
  uart_print(temp);
  uart_print("C\\n");
  delay_ms(450);
}`,

    'uart-chase': `// Bit-shift LED scanner + live UART byte stream
uint8_t pos = 0;
int8_t dir = 1;

void setup() {
  DDRB  = 0xFF;
  TCCR0 = 0b00001010;  // Fast PWM (/8)
  OCR0A = 96;
}

void loop() {
  PORTB = (1 << pos);
  uart_tx(0x30 + pos); // Send ASCII '0'..'7' on UART TX
  pos += dir;
  if (pos >= 7) dir = -1;
  if (pos <= 0) dir = 1;
  delay_ms(160);
}`,

    'manual': `// Blank firmware — tap bits directly in the Register Bank
// Try setting DDRB bits to 1, then toggling PORTB bits,
// or enable TCCR0 PWM (bit 3 + bit 0) and adjust OCR0A.
void setup() {
  DDRB = 0x0F;   // PB0..PB3 outputs, PB4..PB7 left Hi-Z
  PORTB = 0x05;
}

void loop() {
  delay_ms(200);
}`
  };

  const PRESET_HINTS = {
    'pwm-int0': 'Drag ADC0 pot to control motor PWM, press INT0 (PD2) to toggle run/stop, or clear SREG bit 7 to mask the interrupt.',
    'i2c-temp': 'Drag I2C 0x76 temp past 60°C for the PB7 alarm, or tap "trig: bus" below to freeze and inspect a decoded I2C read frame.',
    'uart-chase': 'PB0..PB7 scans across the LEDs while streaming ASCII digits over UART TX. Tap "trig: bus" or toggle "hex: on" to inspect.',
    'manual': 'Tap bits in DDRB (output enable) and PORTB (LED state) to see Hi-Z vs driven outputs, or enable TCCR0 PWM manually.'
  };

  const editor = document.getElementById('code-editor');
  const presetSel = document.getElementById('preset-sel');
  const btnRun = document.getElementById('btn-run');
  const btnReset = document.getElementById('btn-reset');
  const mcuDot = document.getElementById('mcu-dot');
  const mcuStatus = document.getElementById('mcu-status');
  const compileMsg = document.getElementById('compile-msg');
  const regList = document.getElementById('reg-list');
  const regInfo = document.getElementById('reg-info');
  const ledBank = document.getElementById('led-bank');
  const serialOut = document.getElementById('serial-out');
  const uartHexBtn = document.getElementById('uart-hex');
  const irqNote = document.getElementById('irq-note');
  const pwmInfoEl = document.getElementById('pwm-info');
  const adc0Slider = document.getElementById('adc0-slider');
  const adc0Val = document.getElementById('adc0-val');
  const tempSlider = document.getElementById('temp-slider');
  const tempVal = document.getElementById('temp-val');
  const laMode = document.getElementById('la-mode');
  const laTrig = document.getElementById('la-trig');
  const laHold = document.getElementById('la-hold');
  const hintBar = document.getElementById('hint-bar');
  const hintText = document.getElementById('hint-text');

  const motorCanvas = document.getElementById('motor-canvas');
  const mCtx = motorCanvas.getContext('2d');
  let rotorAngle = 0;
  let hexMode = false;
  let serialLog = [];

  // Build Register Bank DOM
  const regEls = {};
  for (const def of REG_DEFS) {
    const row = document.createElement('div');
    row.className = 'reg-row';
    row.title = def.desc;
    row.addEventListener('mouseenter', () => {
      regInfo.textContent = `${def.name} (${def.addr}) — ${def.desc}`;
    });

    const head = document.createElement('div');
    head.className = 'reg-name';
    head.innerHTML = `${def.name}<span class="reg-addr">${def.addr}</span>`;

    const group = document.createElement('div');
    group.className = 'bit-group';
    const bitBtns = [];
    for (let b = 7; b >= 0; b--) {
      const btn = document.createElement('button');
      btn.className = 'bit-btn' + (def.ro ? ' ro' : '');
      btn.innerHTML = `0<span>${def.bits[7 - b]}</span>`;
      const showBitInfo = () => {
        const tag = def.bits[7 - b];
        regInfo.textContent = `${def.name} bit ${b}${tag !== '-' ? ` [${tag}]` : ''} — ${def.desc}${def.ro ? ' (read-only)' : ' (tap to toggle)'}`;
      };
      btn.addEventListener('mouseenter', showBitInfo);
      if (!def.ro) {
        btn.addEventListener('click', () => {
          MCU.toggleBit(def.name, b);
          showBitInfo();
        });
      }
      group.appendChild(btn);
      bitBtns[b] = btn;
    }

    const hex = document.createElement('div');
    hex.className = 'reg-hex';
    hex.textContent = '0x00';

    row.append(head, group, hex);
    regList.appendChild(row);
    regEls[def.name] = { bitBtns, hex, labels: def.bits };
  }

  regList.addEventListener('mouseleave', () => {
    regInfo.textContent = 'hover or tap any register bit to inspect its function';
  });

  // Build 8x Port B LEDs
  const ledBulbs = [];
  for (let b = 7; b >= 0; b--) {
    const cell = document.createElement('div');
    cell.className = 'led-cell';
    const bulb = document.createElement('div');
    bulb.className = 'led-bulb hiz';
    bulb.textContent = 'Z';
    const lbl = document.createElement('span');
    lbl.textContent = `PB${b}`;
    cell.append(bulb, lbl);
    ledBank.appendChild(cell);
    ledBulbs[b] = bulb;
  }

  function renderSerial() {
    if (hexMode) {
      serialOut.textContent = serialLog.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
    } else {
      serialOut.textContent = serialLog.map(b => (b === 10 || (b >= 32 && b <= 126)) ? String.fromCharCode(b) : '.').join('');
    }
    serialOut.scrollTop = serialOut.scrollHeight;
  }

  MCU.setHooks({
    onUart(byte) {
      Analyzer.pushUart(byte);
      serialLog.push(byte);
      if (serialLog.length > 300) serialLog.shift();
      renderSerial();
    },
    onI2c(tx) {
      Analyzer.pushI2c(tx);
    },
    onIrq(num, fired) {
      irqNote.textContent = fired
        ? `INT${num} serviced (#${MCU.getIsrCount()})`
        : `INT${num} masked (enable SREG.I & EIMSK.I${num})`;
    },
    onError(msg) {
      compileMsg.textContent = `err: ${msg.slice(0, 44)}`;
      mcuDot.className = 'dot err';
    },
    onState() {
      const r = MCU.isRunning();
      btnRun.textContent = r ? 'stop' : 'run';
      btnRun.classList.toggle('active', r);
      mcuDot.className = r ? 'dot run' : 'dot';
      if (r) compileMsg.textContent = 'running';
    }
  });

  window.RegLab.onTrigFire = () => {
    laTrig.classList.remove('armed');
    laHold.classList.add('active');
    laHold.textContent = 'held';
  };

  // Pointer events work cleanly on both desktop mouse and mobile touch
  function bindHwBtn(id, bit) {
    const el = document.getElementById(id);
    const down = (e) => {
      e.preventDefault();
      el.classList.add('pressed');
      MCU.setPinD(bit, 1);
    };
    const up = () => {
      if (!el.classList.contains('pressed')) return;
      el.classList.remove('pressed');
      MCU.setPinD(bit, 0);
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointerleave', up);
    el.addEventListener('pointercancel', up);
  }
  bindHwBtn('hw-int0', 2);
  bindHwBtn('hw-int1', 3);

  function drawMotor(pwm) {
    const w = motorCanvas.width, h = motorCanvas.height;
    mCtx.fillStyle = '#030407';
    mCtx.fillRect(0, 0, w, h);

    const cx = 52, cy = h / 2, r = 34;
    rotorAngle += pwm.duty * 0.42;

    // Stator ring
    mCtx.strokeStyle = pwm.enabled ? '#ffffff' : '#262b3d';
    mCtx.lineWidth = 2.2;
    mCtx.beginPath(); mCtx.arc(cx, cy, r, 0, Math.PI * 2); mCtx.stroke();

    // Spinning rotor blades
    mCtx.strokeStyle = pwm.enabled ? '#7b68ff' : '#404760';
    mCtx.lineWidth = 3.5;
    for (let i = 0; i < 3; i++) {
      const a = rotorAngle + (i * Math.PI * 2) / 3;
      mCtx.beginPath();
      mCtx.moveTo(cx, cy);
      mCtx.lineTo(cx + Math.cos(a) * (r - 6), cy + Math.sin(a) * (r - 6));
      mCtx.stroke();
    }
    mCtx.beginPath(); mCtx.arc(cx, cy, 5, 0, Math.PI * 2);
    mCtx.fillStyle = '#ffffff'; mCtx.fill();

    // Duty bar + RPM readout
    const rpm = Math.round(pwm.duty * 3600);
    const pct = Math.round(pwm.duty * 100);
    mCtx.fillStyle = '#d6dae8';
    mCtx.font = '500 12px IBM Plex Mono, ui-monospace, monospace';
    mCtx.fillText(`DUTY  ${pct}%`, 104, 28);
    mCtx.fillText(`SPEED ${rpm} RPM`, 104, 49);
    mCtx.fillStyle = '#8d94ad';
    mCtx.fillText(`FREQ  ${pwm.freqHz} Hz`, 104, 70);

    mCtx.fillStyle = '#181c28';
    mCtx.fillRect(104, 80, 140, 8);
    mCtx.fillStyle = '#7b68ff';
    mCtx.fillRect(104, 80, Math.round(140 * pwm.duty), 8);
  }

  function frame() {
    for (const def of REG_DEFS) {
      const val = MCU.regs[def.name];
      const ui = regEls[def.name];
      ui.hex.textContent = '0x' + val.toString(16).padStart(2, '0').toUpperCase();
      for (let b = 7; b >= 0; b--) {
        const bit = (val >> b) & 1;
        const btn = ui.bitBtns[b];
        btn.classList.toggle('hi', bit === 1);
        btn.firstChild.textContent = String(bit);
      }
    }

    const ddrb = MCU.regs.DDRB, portb = MCU.regs.PORTB;
    for (let b = 0; b < 8; b++) {
      const isOut = (ddrb >> b) & 1;
      const isHi = (portb >> b) & 1;
      const bulb = ledBulbs[b];
      bulb.className = 'led-bulb ' + (!isOut ? 'hiz' : (isHi ? 'on' : ''));
      bulb.textContent = !isOut ? 'Z' : (isHi ? '1' : '0');
    }

    const pwm = MCU.getPwmInfo();
    pwmInfoEl.textContent = pwm.enabled
      ? `${pwm.freqHz}Hz · ${Math.round(pwm.duty * 100)}%`
      : 'OFF · 0%';
    drawMotor(pwm);

    mcuStatus.textContent = `${MCU.isRunning() ? 'run' : 'stopped'} · 16MHz · ${MCU.getIsrCount()} isr`;
    Analyzer.render(MCU);
    requestAnimationFrame(frame);
  }

  function loadPreset(name) {
    const key = PRESETS[name] ? name : 'pwm-int0';
    presetSel.value = key;
    editor.value = PRESETS[key];
    hintText.textContent = PRESET_HINTS[key] || '';
    serialLog = []; renderSerial();
    Analyzer.clear();
    laMode.value = key === 'i2c-temp' ? 'i2c' : 'mcu';
    Analyzer.setMode(laMode.value);
    MCU.start(editor.value);
  }

  presetSel.addEventListener('change', () => loadPreset(presetSel.value));
  btnRun.addEventListener('click', () => {
    if (MCU.isRunning()) MCU.stop();
    else { serialLog = []; renderSerial(); MCU.start(editor.value); }
  });
  btnReset.addEventListener('click', () => {
    MCU.reset();
    Analyzer.clear();
    serialLog = []; renderSerial();
    compileMsg.textContent = 'reset';
  });

  adc0Slider.addEventListener('input', () => {
    const v = parseInt(adc0Slider.value, 10);
    MCU.setAnalog(0, v);
    adc0Val.textContent = ((v / 1023) * 5).toFixed(2) + 'V';
  });
  tempSlider.addEventListener('input', () => {
    const t = parseInt(tempSlider.value, 10);
    MCU.setAnalog(1, t);
    tempVal.textContent = `${t}°C`;
  });

  uartHexBtn.addEventListener('click', () => {
    hexMode = !hexMode;
    uartHexBtn.textContent = `hex: ${hexMode ? 'on' : 'off'}`;
    uartHexBtn.classList.toggle('active', hexMode);
    renderSerial();
  });
  document.getElementById('uart-clear').addEventListener('click', () => {
    serialLog = []; renderSerial();
  });

  laMode.addEventListener('change', () => Analyzer.setMode(laMode.value));
  laHold.addEventListener('click', () => {
    const next = !Analyzer.isHeld();
    Analyzer.setHeld(next);
    laHold.classList.toggle('active', next);
    laHold.textContent = next ? 'held' : 'hold';
    laTrig.classList.remove('armed');
  });
  laTrig.addEventListener('click', () => {
    Analyzer.armTrigger();
    laTrig.classList.add('armed');
    laHold.classList.remove('active');
    laHold.textContent = 'hold';
  });
  document.getElementById('la-clear').addEventListener('click', () => Analyzer.clear());
  document.getElementById('hint-close').addEventListener('click', () => hintBar.classList.add('hidden'));

  Analyzer.init(document.getElementById('la-canvas'), document.getElementById('la-wrap'));

  const requested = new URLSearchParams(window.location.search).get('preset');
  loadPreset(requested || 'pwm-int0');
  requestAnimationFrame(frame);
})();
