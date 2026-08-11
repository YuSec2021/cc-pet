// Sprite 播放器：按 manifest 加载 sheet、播放状态动画、叠加状态色描边。
// 纯浏览器 API，无框架 —— 社区做宠物只需要出 PNG，不用碰这里。
// 对应 ART-SPEC.md §4/§5/§6。

export const STATE_COLOR = {
  sleeping: '#6B7280', idle: '#9CA3AF', thinking: '#A78BFA', working: '#3B82F6',
  review: '#22C55E', failed: '#F97316', blocked: '#EF4444',
};

const MAX_FPS = 24;     // ART-SPEC §5.1：超过 24 夹到 24（功耗约束）
const FRAME_SLACK = 4;  // setTimeout 不精确，提前 4ms 醒来再用一次 rAF 对齐 vsync

export class PetRenderer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{
   *   petUrl:string, scale?:number, reduceMotion?:boolean, random?:()=>number,
   *   spriteElement?:HTMLImageElement, spriteViewport?:HTMLElement
   * }} opts
   *   petUrl 指向宠物目录（含 manifest.json）
   */
  constructor(canvas, {
    petUrl,
    scale,
    reduceMotion = false,
    random = Math.random,
    spriteElement = null,
    spriteViewport = null,
  } = {}) {
    this.canvas = canvas;
    this.ctx = null;
    this.spriteElement = spriteElement;
    this.spriteViewport = spriteViewport;
    this.cssSprite = false;
    this.petUrl = petUrl.replace(/\/$/, '');
    this.dpr = scale || pickScale();
    this.reduceMotion = reduceMotion;
    this.random = random;

    this.manifest = null;
    this.sheets = new Map();        // stateKey -> {img, frameW, frameH}
    this.sheetPromises = new Map(); // stateKey -> Promise，防止同一资源重复解码
    this.glowCache = new Map();     // `${stateKey}:${frame}:${color}` -> canvas

    this.state = 'sleeping';
    this.sub = '';
    this.frame = 0;
    this.acc = 0;
    this.last = 0;
    this.visible = true;
    this.running = false;
    this.raf = null;
    this.timer = null;
    this.drawnKey = null;           // 上一次真正画到画布上的帧，用于跳过无变化的重绘
    this.drawnFrame = -1;
    this.idleActions = [];
    this.activeIdleAction = null;
    this.nextIdleActionAt = 0;
    this.idleCooldowns = new Map();
  }

  async load() {
    const m = await (await fetch(`${this.petUrl}/manifest.json`)).json();
    this.manifest = m;
    this.cssSprite = m.render?.mode === 'css-sprite' &&
      Boolean(this.spriteElement && this.spriteViewport);
    if (!m.scales.includes(this.dpr)) this.dpr = m.scales.includes(2) ? 2 : m.scales[0];

    const size = (m.canvas?.w ?? 64) * this.dpr;
    this.canvas.width = size;
    this.canvas.height = size;
    if (!this.cssSprite) {
      this.ctx = this.canvas.getContext('2d', { alpha: true });
      this.ctx.imageSmoothingEnabled = false;
    }

    const initialKeys = this.cssSprite ? ['idle', 'sleeping'] : Object.keys(m.states);
    await Promise.all(initialKeys.map((key) => this.ensureSheet(key)));

    if (!this.sheets.has('idle')) throw new Error(`宠物包不可用：${this.petUrl} 缺少 idle sprite`);
    if (this.cssSprite) {
      this.canvas.style.display = 'none';
      this.spriteViewport.style.display = 'block';
    }
    for (const action of m.idleActions?.actions ?? []) this.registerIdleAction(action);
    return m;
  }

  /** 按需解码状态资源；状态文本和气泡不等待图片加载。 */
  ensureSheet(key) {
    if (this.sheets.has(key)) return Promise.resolve(this.sheets.get(key));
    if (!this.manifest?.states[key]) return Promise.resolve(null);
    if (this.sheetPromises.has(key)) return this.sheetPromises.get(key);

    const file = `${this.petUrl}/sprites/${key.replace(/\./g, '-')}@${this.dpr}x.png`;
    const promise = loadImage(file)
      .then((img) => {
        const sheet = {
          img,
          url: file,
          frameW: img.width / this.manifest.states[key].frames,
          frameH: img.height,
        };
        this.sheets.set(key, sheet);
        return sheet;
      })
      .catch(() => null)
      .finally(() => this.sheetPromises.delete(key));
    this.sheetPromises.set(key, promise);
    return promise;
  }

  preloadAll() {
    return Promise.all(Object.keys(this.manifest?.states ?? {}).map((key) => this.ensureSheet(key)));
  }

  /** 解析实际要播的动画键：优先子表情，缺失回退到主状态（ART-SPEC §3.2） */
  resolveKey() {
    const desired = this.desiredKey();
    if (this.sheets.has(desired)) return desired;
    if (this.sheets.has(this.state)) return this.state;
    return 'idle';
  }

  desiredKey() {
    if (this.canPlayIdleActions() && this.activeIdleAction &&
        this.manifest?.states[this.activeIdleAction.key])
      return this.activeIdleAction.key;
    if (this.sub) {
      const k = `${this.state}.${this.sub}`;
      if (this.manifest?.states[k]) return k;
    }
    return this.manifest?.states[this.state] ? this.state : 'idle';
  }

  setState(state, sub = '') {
    if (state === this.state && sub === this.sub) {
      if (this.canPlayIdleActions()) {
        for (const action of this.idleActions) this.ensureSheet(action.key);
        this.resume();
      }
      return;
    }
    this.state = state;
    this.sub = sub;
    this.frame = 0;                  // once 型动画必须从头播
    this.acc = 0;
    this.activeIdleAction = null;
    this.nextIdleActionAt = 0;
    this.drawnKey = null;            // 状态变了描边色也变，缓存作废
    const desired = this.desiredKey();
    this.ensureSheet(desired).then((sheet) => {
      if (sheet && this.desiredKey() === desired) this.redrawNow();
    });
    // 随机待机动作稍后才触发；idle 与长时间无会话的 sleeping 都提前准备资源。
    if (this.canPlayIdleActions()) {
      for (const action of this.idleActions) this.ensureSheet(action.key);
    }
    this.resume();                   // 上一个状态可能已定格并停掉了调度
  }

  redrawNow() {
    this.drawnKey = null;
    if (!this.running) return;
    if (this.raf != null) cancelAnimationFrame(this.raf);
    if (this.timer != null) clearTimeout(this.timer);
    this.raf = null;
    this.timer = null;
    this.last = performance.now();
    this.schedule(0);
  }

  /**
   * 注册一个可随机触发的待机动作。扩展包只需新增 sprite state，再注册配置，
   * 不需要修改随机调度器。相同 id 会原位替换，便于主题包覆盖权重。
   */
  registerIdleAction(action) {
    if (!action || typeof action.id !== 'string' || !action.id ||
        typeof action.key !== 'string' || !action.key)
      throw new TypeError('待机动作必须包含非空 id 和 key');
    const normalized = {
      id: action.id,
      key: action.key,
      weight: Math.max(0, Number(action.weight ?? 1)),
      cooldownMs: Math.max(0, Number(action.cooldownMs ?? 0)),
    };
    const index = this.idleActions.findIndex((item) => item.id === normalized.id);
    if (index >= 0) this.idleActions[index] = normalized;
    else this.idleActions.push(normalized);
    return normalized;
  }

  unregisterIdleAction(id) {
    const before = this.idleActions.length;
    this.idleActions = this.idleActions.filter((action) => action.id !== id);
    if (this.activeIdleAction?.id === id) this.finishIdleAction(0);
    return this.idleActions.length !== before;
  }

  triggerIdleAction(id, t = performance.now()) {
    if (!this.canPlayIdleActions() || this.reduceMotion) return false;
    const action = this.idleActions.find((item) => item.id === id);
    if (!action || !this.sheets.has(action.key)) return false;
    this.beginIdleAction(action, t);
    this.resume();
    return true;
  }

  setVisible(v) {
    this.visible = v;
    if (!v) this.stop();
    else this.start();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    this.schedule(0);
  }

  stop() {
    // 窗口不可见时完全停掉动画循环（DESIGN.md §5.4）
    this.running = false;
    if (this.raf != null) cancelAnimationFrame(this.raf);
    if (this.timer != null) clearTimeout(this.timer);
    this.raf = null;
    this.timer = null;
  }

  /**
   * 按"下一帧真正到期的时间"调度，而不是每个 vsync 都醒。
   * idle/sleeping 是 4fps，之前在 120Hz 屏上等于 30 倍空转重绘 ——
   * 而这是个透明置顶层，每次重绘都要让合成器重刷整块区域。
   * wait 为 Infinity 表示画面已经静止（定格动画 / reduceMotion），彻底不排期。
   */
  schedule(wait) {
    if (!this.running || !Number.isFinite(wait)) return;
    const paint = () => { this.raf = null; this.step(performance.now()); };
    if (wait > FRAME_SLACK) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.raf = requestAnimationFrame(paint);
      }, wait - FRAME_SLACK);
    } else {
      this.raf = requestAnimationFrame(paint);
    }
  }

  /** 画面从静止态被外部改动唤醒（setState / 手动触发待机动作） */
  resume() {
    if (!this.running || this.raf != null || this.timer != null) return;
    this.last = performance.now();
    this.schedule(0);
  }

  step(t) {
    const dt = t - this.last;
    this.last = t;
    const startedIdleAction = this.maybeStartIdleAction(t);
    let key = this.resolveKey();
    let meta = this.manifest.states[key];

    if (this.reduceMotion) {
      this.frame = 0;
    } else {
      const fps = Math.min(meta.fps, MAX_FPS);
      this.acc += startedIdleAction ? 0 : dt;
      const step = 1000 / fps;
      while (this.acc >= step) { this.acc -= step; this.frame++; }
      if (this.activeIdleAction && meta.loop === false && this.frame >= meta.frames) {
        this.finishIdleAction(t);
        key = this.manifest.states[this.state] ? this.state : 'idle';
        meta = this.manifest.states[key];
      } else if (meta.loop === false) {
        this.frame = Math.min(this.frame, meta.frames - 1);
      } else {
        this.frame %= meta.frames;
      }
    }

    // 帧号和动画键都没变就不碰画布：省掉 clearRect + drawImage + 一次图层合成
    const frame = this.frame % meta.frames;
    if (key !== this.drawnKey || frame !== this.drawnFrame) this.draw(key, frame);
    this.schedule(this.nextWakeIn(t, meta));
  }

  /** 距离下一次必须重绘还有多久；Infinity 表示画面已静止 */
  nextWakeIn(t, meta) {
    let wait = Infinity;
    // 定格动画播到最后一帧就可以停止排期了 —— 但待机动作例外：
    // 它要靠再推进一帧（frame >= frames）才会触发 finishIdleAction 回到 idle，
    // 在 frames-1 就停掉调度，宠物会永远卡在那个小动作的最后一帧上。
    const settled =
      meta.loop === false && !this.activeIdleAction && this.frame >= meta.frames - 1;
    if (!this.reduceMotion && meta.frames > 1 && !settled)
      wait = Math.max(0, 1000 / Math.min(meta.fps, MAX_FPS) - this.acc);
    // 待机时还要为随机小动作留一次唤醒
    if (this.canPlayIdleActions() && !this.reduceMotion && !this.activeIdleAction && this.nextIdleActionAt)
      wait = Math.min(wait, Math.max(0, this.nextIdleActionAt - t));
    return wait;
  }

  maybeStartIdleAction(t) {
    if (!this.canPlayIdleActions() || this.reduceMotion || this.activeIdleAction) return false;
    if (!this.nextIdleActionAt) {
      this.scheduleNextIdleAction(t);
      return false;
    }
    if (t < this.nextIdleActionAt) return false;

    const available = this.idleActions.filter((action) =>
      action.weight > 0 &&
      this.sheets.has(action.key) &&
      (this.idleCooldowns.get(action.id) ?? 0) <= t
    );
    const action = this.pickWeighted(available);
    if (!action) {
      this.scheduleNextIdleAction(t);
      return false;
    }
    this.beginIdleAction(action, t);
    return true;
  }

  beginIdleAction(action, t) {
    this.activeIdleAction = action;
    this.idleCooldowns.set(action.id, t + action.cooldownMs);
    this.nextIdleActionAt = 0;
    this.frame = 0;
    this.acc = 0;
  }

  finishIdleAction(t) {
    this.activeIdleAction = null;
    this.frame = 0;
    this.acc = 0;
    this.scheduleNextIdleAction(t);
  }

  scheduleNextIdleAction(t) {
    const config = this.manifest?.idleActions ?? {};
    const min = Math.max(0, Number(config.minDelayMs ?? 4000));
    const max = Math.max(min, Number(config.maxDelayMs ?? 9000));
    this.nextIdleActionAt = t + min + this.randomUnit() * (max - min);
  }

  /** manifest 可扩展无任务状态；旧宠物包未声明时仍只在 idle 下播放。 */
  canPlayIdleActions() {
    const states = this.manifest?.idleActions?.states;
    return (Array.isArray(states) && states.length ? states : ['idle']).includes(this.state);
  }

  pickWeighted(actions) {
    const total = actions.reduce((sum, action) => sum + action.weight, 0);
    if (!(total > 0)) return null;
    let cursor = this.randomUnit() * total;
    for (const action of actions) {
      cursor -= action.weight;
      if (cursor < 0) return action;
    }
    return actions.at(-1) ?? null;
  }

  randomUnit() {
    const value = Number(this.random());
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(0.999999999, value));
  }

  draw(key, frame) {
    if (this.cssSprite) {
      this.drawCssSprite(key, frame);
      return;
    }

    const { ctx, canvas } = this;
    const sheet = this.sheets.get(key);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    this.drawnKey = sheet ? key : null;
    this.drawnFrame = frame;
    if (!sheet) return;

    const color = STATE_COLOR[this.state] || STATE_COLOR.idle;
    const glow = this.manifest.glow?.mode ?? 'outline';
    const excluded = this.manifest.glow?.exclude ?? [];
    if (glow !== 'none' && !excluded.includes(this.state)) {
      ctx.globalAlpha = this.manifest.glow?.opacity ?? 0.85;
      ctx.drawImage(this.glowFor(key, frame, color),
                    frame * canvas.width, 0, canvas.width, canvas.height,
                    0, 0, canvas.width, canvas.height);
      ctx.globalAlpha = 1;
    }
    ctx.drawImage(sheet.img, frame * sheet.frameW, 0, sheet.frameW, sheet.frameH,
                  0, 0, canvas.width, canvas.height);
  }

  /**
   * 优化路径：PNG 已在构建期包含状态色描边，运行时只切换 sheet 并移动 <img>。
   * 不创建 Canvas2D/离屏 Canvas，也不会每帧重新上传像素。
   */
  drawCssSprite(key, frame) {
    const sheet = this.sheets.get(key);
    this.drawnKey = sheet ? key : null;
    this.drawnFrame = frame;
    if (!sheet) return;

    const frames = this.manifest.states[key].frames;
    if (this.spriteElement.src !== new URL(sheet.url, location.href).href)
      this.spriteElement.src = sheet.url;
    this.spriteElement.style.width = `${frames * 100}%`;
    this.spriteElement.style.transform = `translate3d(${-frame * 100 / frames}%,0,0)`;
  }

  /**
   * 从 sprite 的 alpha 生成状态色描边。
   * 用 8 方向平移 + source-in 着色，比逐像素快得多，且结果是硬边（符合像素风）。
   *
   * 缓存粒度是"整条 sheet × 颜色"而不是"单帧 × 颜色"：一次合成把所有帧都描好，
   * 缓存对象数从上百降到每状态一个，也不再需要满了就整表 clear 的锯齿式回收。
   */
  glowFor(key, frame, color) {
    const id = `${key}:${color}`;
    const hit = this.glowCache.get(id);
    if (hit) return hit;

    const sheet = this.sheets.get(key);
    const frames = this.manifest.states[key].frames;
    const w = this.canvas.width, h = this.canvas.height;
    const off = document.createElement('canvas');
    off.width = w * frames; off.height = h;
    const o = off.getContext('2d');
    o.imageSmoothingEnabled = false;

    const r = Math.max(1, Math.round(this.dpr));      // 描边宽度随倍率走，视觉上恒为 1 逻辑像素
    for (let i = 0; i < frames; i++) {
      o.save();
      o.beginPath();
      o.rect(i * w, 0, w, h);
      o.clip();                                       // 贴边的宠物不能把描边糊到隔壁帧
      for (const [dx, dy] of [[-r,0],[r,0],[0,-r],[0,r],[-r,-r],[r,-r],[-r,r],[r,r]])
        o.drawImage(sheet.img, i * sheet.frameW, 0, sheet.frameW, sheet.frameH,
                    i * w + dx, dy, w, h);
      o.restore();
    }

    o.globalCompositeOperation = 'source-in';
    o.fillStyle = color;
    o.fillRect(0, 0, off.width, off.height);

    this.glowCache.set(id, off);
    return off;
  }
}

function pickScale() {
  const d = globalThis.devicePixelRatio || 1;
  return d >= 2.5 ? 3 : 2;
}

function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error(`加载失败: ${src}`));
    img.src = src;
  });
}
