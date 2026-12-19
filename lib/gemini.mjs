/**
 * Gemini 网页版出图 / 出视频 —— 通过 ego lite 的 `ego-browser` CLI 驱动已登录的
 * gemini.google.com 页面，不碰私有 protobuf 接口。
 *
 * 为什么走浏览器而不是 HTTP：
 *   - Gemini 的生成走 `geminiweb-pa.clients6.google.com/v1/processSession`，
 *     请求体是 base64 protobuf + gsessionid/SID/RID/SAPISIDHASH，纯 HTTP
 *     重放要么逆很久、要么随时随改版挂掉；
 *   - 用真实浏览器发请求，TLS/HTTP2/cookie/风控特征都和正常用户一致，
 *     封号风险也最低（2026-12-18 实测）。
 *
 * 速度要点：
 *   1. 复用同一个 ego task space（不每次 createTaskSpace，省掉启动开销）；
 *   2. 生成前先把新对话页 `goto` 好并等输入框可见，之后只做 fill+click；
 *   3. 出图用 300ms 间隔轮询（实测平均 15s，其中 13s 是模型时间）；
 *   4. 取图用 canvas.toDataURL（blob: 直接 fetch 会失败，实测 TypeError）；
 *   5. 视频通过页面内 <a download> 触发下载事件再落盘（video 的 src 是
 *      contribution.usercontent.google.com 的下载链接）。
 */

import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** 默认 ego-browser 可执行文件位置（~/.local/bin，安装器放这里）。 */
const DEFAULT_EGO_BIN = join(homedir(), ".local", "bin", "ego-browser");

/** ego task space 名；固定，复用同一个以省掉空间创建开销。 */
export const EGO_SPACE_NAME = "dsh-gemini-image";

/** 找 ego-browser 可执行文件。 */
export function findEgoBin(explicit) {
  if (typeof explicit === "string" && explicit.trim() !== "") return explicit.trim();
  return DEFAULT_EGO_BIN;
}

/**
 * 跑一次 `ego-browser nodejs -e <script>`。
 *
 * 用 spawn 而不是 exec：ego-browser 输出可能很大（dataURL 数 MB），
 * 用管道累积避免 maxBuffer。
 */
function runEgo(bin, script, { timeoutMs = 180_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["nodejs", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error(`ego-browser 超时（${timeoutMs}ms）`));
    }, timeoutMs);
    if (signal) signal.addEventListener("abort", () => { try { child.kill("SIGKILL"); } catch {} }, { once: true });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      // ego-browser 把脚本的 console 输出写到 stderr（不是 stdout）；两路都并进来再解析。
      const all = out + "\n" + err;
      if (code === 0 || all.includes("[gemini-result]")) resolve(all);
      else reject(new Error(`ego-browser 退出码 ${code}: ${all.slice(-800)}`));
    });
  });
}

/** 从 ego-browser 输出里取最后一行 `[gemini-result] {...}` 的 JSON。 */
function parseResult(out) {
  const lines = out.split(/\r?\n/).filter((l) => l.includes("[gemini-result]"));
  if (lines.length === 0) throw new Error("ego-browser 没有返回结果标记");
  const raw = lines[lines.length - 1];
  const idx = raw.indexOf("[gemini-result] ");
  return JSON.parse(raw.slice(idx + "[gemini-result] ".length));
}

function jsString(v) {
  // 嵌进 JS 模板字符串里：必须转义反引号与 ${，否则提示词里含这些字符会破坏脚本
  return JSON.stringify(String(v)).replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
}

/**
 * 嵌进 ego 脚本里的「填写提示词并确保真的发出去」片段。
 *
 * ## 为什么必须校验（2026-12-19 实测）
 *
 * Gemini 的发送按钮在**输入框还是空的时候是禁用态**。`page.fill()` 返回后
 * 按钮不一定已经变成可用（React 异步重渲染），此时立刻 `page.click()` 点中的
 * 仍是被禁用的按钮 —— 点击静默不生效，提示词留在输入框里，脚本却开始等图，
 * 一路等到 150 秒超时。用户看到的就是「输入了提示词但没发送」。
 *
 * 所以这里：先等按钮 enabled → 点一次 → 再用「输入框被清空」确认发出去了；
 * 没发出去就退回按 Enter 再确认一次。
 */
function submitPromptJs() {
  return `
  const waitSendReady = async (timeout) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const ok = await page.evaluate(() => {
        const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') || '') === '发送');
        return Boolean(b) && b.disabled === false && b.offsetParent !== null;
      });
      if (ok) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };
  const inputCleared = async () => page.evaluate(() => {
    const el = document.querySelector('[contenteditable="true"]');
    if (!el) return true;
    return (el.innerText || '').trim() === '';
  });
  const submitPrompt = async () => {
    if (!(await waitSendReady(15000))) throw new Error('发送按钮一直不可用');
    await page.click('loc=role:button[name="发送"]');
    // 等输入框被清空 = 这条消息确实提交了
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      if (await inputCleared()) return true;
    }
    // 兜底：用 Enter 再试一次（Gemini 支持回车发送）
    try {
      await page.press('[contenteditable="true"]', 'Enter');
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 150));
        if (await inputCleared()) return true;
      }
    } catch {}
    throw new Error('提示词没有发出去（输入框仍留有内容）');
  };
`;
}


/**
 * 共享的「打开页面并拿到 task/page」引导脚本片段。
 *
 * 只等 domcontentloaded：Gemini 首页的 load 事件经常拖到 15s 以上（实测超时），
 * 后面 waitForSelector 等输入框可见才是真正的就绪信号。
 */
function bootstrapJs() {
  return `
  let task;
  try { task = await useTaskSpace(${jsString(EGO_SPACE_NAME)}); }
  catch { task = await createTaskSpace(${jsString(EGO_SPACE_NAME)}); }
  const page = task.page("p1");
  try {
    await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded", timeout: 30000 });
  } catch {}
  await page.waitForSelector('[contenteditable="true"]', { state: "visible", timeout: 30000 });
`;
}

/**
 * 让 Gemini 生成一张图，返回 PNG 字节。
 *
 * @param {object} opts
 * @param {string} opts.prompt 提示词
 * @param {string} [opts.egoBin] ego-browser 可执行文件
 * @param {number} [opts.timeoutMs] 整个工具调用的超时，默认 180s
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{data: Buffer, width: number, height: number, model: string}>}
 */
export async function geminiGenerate({ prompt, egoBin, timeoutMs = 180_000, signal }) {
  const text = String(prompt ?? "").trim();
  if (!text) throw new Error("`prompt` 不能为空");

  const bin = findEgoBin(egoBin);
  const script = `
const promptText = ${jsString(text)};
(async () => {
  const t0 = Date.now();
${bootstrapJs()}
  // 记录已有图片的 src，避免把上一轮对话的图当成本次结果
  const before = await page.evaluate(() =>
    [...document.querySelectorAll('img')].filter(i => i.naturalWidth > 200 && (i.src || '').startsWith('blob:')).map(i => i.src));

  await page.fill('[contenteditable="true"]', promptText);
${submitPromptJs()}
  await submitPrompt();

  // 轮询等新图出现：300ms 间隔
  let found = null;
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    found = await page.evaluate((seen) => {
      const imgs = [...document.querySelectorAll('img')].filter(i => i.naturalWidth > 200 && (i.src || '').startsWith('blob:'));
      const fresh = imgs.filter(i => !seen.includes(i.src));
      if (!fresh.length) return null;
      const i = fresh[fresh.length - 1];
      return { w: i.naturalWidth, h: i.naturalHeight, src: i.src };
    }, before);
    if (found) break;
  }
  if (!found) {
    console.log("[gemini-result] " + JSON.stringify({ ok: false, error: "等待图片超时（150s）" }));
    return;
  }

  // blob: 直接 fetch 会失败 → 用画布取像素再 toDataURL
  const dataUrl = await page.evaluate((src) => {
    const img = [...document.querySelectorAll('img')].find(i => i.src === src);
    if (!img) return "";
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    return c.toDataURL('image/png');
  }, found.src);
  if (!dataUrl || !dataUrl.includes(",")) {
    console.log("[gemini-result] " + JSON.stringify({ ok: false, error: "取图失败" }));
    return;
  }
  // 从页面文字里找模型名（Nano Banana ...）
  let model = "";
  try {
    model = await page.evaluate(() => {
      const m = document.body.innerText.match(/使用\\s*(Nano Banana[^\\n]{0,20})/);
      return m ? m[1].trim() : "";
    });
  } catch {}
  console.log("[gemini-result] " + JSON.stringify({
    ok: true,
    width: found.w,
    height: found.h,
    model,
    dataUrl,
    ms: Date.now() - t0,
  }));
})().catch((e) => {
  console.log("[gemini-result] " + JSON.stringify({ ok: false, error: String(e && e.message || e) }));
});
`;
  const out = await runEgo(bin, script, { timeoutMs: timeoutMs + 15_000, signal });
  const result = parseResult(out);
  if (!result.ok) throw new Error(result.error || "Gemini 出图失败");
  const b64 = String(result.dataUrl).split(",")[1] || "";
  return {
    data: Buffer.from(b64, "base64"),
    width: Number(result.width) || 0,
    height: Number(result.height) || 0,
    model: String(result.model || ""),
  };
}

/**
 * 让 Gemini 生成一段视频（走网页版「制作视频」工具）。
 *
 * 流程：打开页面 → 上传和工具 → 更多工具 → 制作视频 → 若弹「发起新对话？」
 * 则确认 → 填提示词 → 发送 → 等 video 元素就绪（实测 45~60 秒）→ 通过页面内
 * <a download> 触发下载事件，把视频字节落到文件里再读回来。
 *
 * @param {object} opts
 * @param {string} opts.prompt 提示词
 * @param {string} [opts.egoBin]
 * @param {number} [opts.timeoutMs] 默认 600s（实测视频要几分钟）
 * @param {AbortSignal} [opts.signal]
 * @param {string} [opts.saveDir] 保存目录（默认系统临时目录下的 dsh-gemini-video）
 * @returns {Promise<{data: Buffer, size: number, path: string, width: number, height: number, duration: number}>}
 */
export async function geminiGenerateVideo({ prompt, egoBin, timeoutMs = 600_000, signal, saveDir }) {
  const text = String(prompt ?? "").trim();
  if (!text) throw new Error("`prompt` 不能为空");
  const bin = findEgoBin(egoBin);
  const dir = saveDir || join(tmpdir(), "dsh-gemini-video");
  const script = `
const promptText = ${jsString(text)};
const saveDir = ${jsString(dir)};
const fs = await import("node:fs/promises");
(async () => {
  const t0 = Date.now();
  await fs.mkdir(saveDir, { recursive: true });
${bootstrapJs()}
  // 打开「上传和工具」→「更多工具」→「制作视频」
  await page.click('loc=role:button[name="上传和工具"]');
  await new Promise((r) => setTimeout(r, 500));
  await page.hover('loc=role:menuitem[name="更多工具"]');
  await new Promise((r) => setTimeout(r, 500));
  await page.click('loc=role:menuitemcheckbox[name="制作视频"]');
  await new Promise((r) => setTimeout(r, 800));

  // 可能弹「发起新对话？」确认框：点「发起新对话」按钮
  try {
    const hasDialog = await page.evaluate(() => {
      const d = document.querySelector('[role="dialog"]');
      return d !== null && /发起新对话/.test(d.innerText || "");
    });
    if (hasDialog) {
      await page.click('loc=role:button[name="发起新对话"]');
      await new Promise((r) => setTimeout(r, 1500));
    }
  } catch {}
  await page.waitForSelector('[contenteditable="true"]', { state: "visible", timeout: 30000 });

  const beforeVideos = await page.evaluate(() => document.querySelectorAll('video').length);
  await page.fill('[contenteditable="true"]', promptText);
${submitPromptJs()}
  await submitPrompt();

  // 轮询等待新视频出现（等 readyState >= 1 才有 videoWidth / duration）
  let found = null;
  const deadline = Date.now() + ${Number(timeoutMs) - 30_000};
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    found = await page.evaluate((beforeCount) => {
      const vids = [...document.querySelectorAll('video')];
      if (vids.length <= beforeCount) return null;
      const v = vids[vids.length - 1];
      const src = v.currentSrc || v.src || "";
      if (!src) return null;
      // 刚出现时可能 readyState=0，这时读出来全是 0。
      if (v.readyState < 1) return null;
      return { src, w: v.videoWidth || 0, h: v.videoHeight || 0, dur: Number(v.duration) || 0 };
    }, beforeVideos);
    if (found) break;
  }
  if (!found) {
    console.log("[gemini-result] " + JSON.stringify({ ok: false, error: "等待视频超时" }));
    return;
  }

  // 下载前再读一次元数据（轮询触发时 video 可能还没加载出 duration）
  try {
    const meta = await page.evaluate(() => {
      const vids = [...document.querySelectorAll('video')];
      const v = vids[vids.length - 1];
      return v ? { w: v.videoWidth || 0, h: v.videoHeight || 0, dur: Number(v.duration) || 0 } : null;
    });
    if (meta) { found.w = meta.w || found.w; found.h = meta.h || found.h; found.dur = meta.dur || found.dur; }
  } catch {}

  // 下载：页面内创建 <a download> 触发浏览器下载事件，再保存到文件
  const outPath = saveDir + "/gemini-video-" + Date.now() + ".mp4";
  const dlPromise = page.waitForEvent("download", { timeout: 60000 });
  await page.evaluate((u) => {
    const a = document.createElement('a');
    a.href = u;
    a.download = 'gemini-video.mp4';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, found.src);
  const download = await dlPromise;
  await download.saveAs(outPath);
  const buf = await fs.readFile(outPath);
  console.log("[gemini-result] " + JSON.stringify({
    ok: true, path: outPath, size: buf.length,
    width: found.w, height: found.h, duration: found.dur, ms: Date.now() - t0,
  }));
})().catch((e) => {
  console.log("[gemini-result] " + JSON.stringify({ ok: false, error: String(e && e.message || e) }));
});
`;
  const out = await runEgo(bin, script, { timeoutMs: timeoutMs + 30_000, signal });
  const result = parseResult(out);
  if (!result.ok) throw new Error(result.error || "Gemini 视频生成失败");
  const fs = await import("node:fs/promises");
  const data = await fs.readFile(result.path);
  return { data, size: data.length, path: result.path, width: result.width, height: result.height, duration: result.duration };
}
