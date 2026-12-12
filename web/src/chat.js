import { Marked } from 'marked';
import DOMPurify from 'dompurify';

// 会話パネル：選んだセッションの会話ログを表示し、追記をリアルタイムに反映する。
// 会話ログの読み取りは Swift 側（TranscriptWatcher）が行い、window.orbery.transcript() に渡してくる。

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// 会話に含まれる生の HTML はそのまま描画せず、文字として出す
const markdown = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html: (token) => escapeHtml(token.text ?? token.raw ?? ''),
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      // 相対パスのリンク（README.md など）は開けないので文字として出す
      if (!/^https?:\/\//i.test(href || '')) return `<code>${text}</code>`;
      return `<a href="${escapeHtml(href)}"${title ? ` title="${escapeHtml(title)}"` : ''}>${text}</a>`;
    },
    image: ({ text }) => escapeHtml(text ? `［画像: ${text}］` : '［画像］'),
  },
});

/** システムが差し込むタグ（<system-reminder> など）を取り除いた、ユーザーが打った本文 */
function cleanUserText(text) {
  return String(text)
    .replace(/<([a-zA-Z][\w-]*)(\s[^>]*)?>[\s\S]*?<\/\1>/g, '')
    .replace(/<[a-zA-Z][\w-]*(\s[^>]*)?\/>/g, '')
    .trim();
}

function relPath(p, cwd) {
  if (cwd && p.startsWith(cwd + '/')) return p.slice(cwd.length + 1);
  return p;
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date().toDateString() === d.toDateString();
  const hm = d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  return today ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

export function createChat({ bridge, getSession, describe }) {
  const panel = document.getElementById('chat');
  const titleEl = panel.querySelector('.title');
  const statusEl = panel.querySelector('.status');
  const pathEl = panel.querySelector('.path');
  const footer = panel.querySelector('footer');
  const list = document.getElementById('messages');
  const jump = document.getElementById('jump');

  let currentId = null;
  let tools = new Map(); // tool_use id -> 要素
  let lastUserTs = '';
  let onChange = () => {};

  panel.querySelector('.close').addEventListener('click', () => close());
  jump.addEventListener('click', () => scrollToBottom());
  list.addEventListener('scroll', () => {
    if (nearBottom()) jump.hidden = true;
  });

  function nearBottom() {
    return list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  }
  function scrollToBottom() {
    list.scrollTop = list.scrollHeight;
    jump.hidden = true;
  }

  function open(id) {
    const s = getSession(id);
    if (!s) return;
    currentId = id;
    tools = new Map();
    lastUserTs = '';
    list.innerHTML = '<div class="note">読み込み中…</div>';
    jump.hidden = true;
    panel.hidden = false;
    refreshHeader();
    if (bridge) bridge.postMessage({ open: id, cwd: s.cwd });
    else list.innerHTML = '<div class="note">会話の表示はアプリの中でのみ使えます</div>';
    onChange(id);
  }

  function close() {
    if (!currentId) return;
    currentId = null;
    panel.hidden = true;
    if (bridge) bridge.postMessage({ close: true });
    onChange(null);
  }

  function refreshHeader() {
    if (!currentId) return;
    const s = getSession(currentId);
    if (!s) {
      footer.textContent = 'このセッションは終了しました';
      return;
    }
    const d = describe(s);
    titleEl.textContent = s.name || s.prompt || d.folder;
    statusEl.innerHTML = `<span class="dot" style="background:${d.color}"></span> ${escapeHtml(d.label)}`;
    pathEl.textContent = s.cwd;
    footer.textContent =
      s.status === 'idle' || s.status === 'done' ? '直近の会話を表示しています' : 'リアルタイムで表示中';
  }

  function appendItem(item) {
    let el;
    switch (item.k) {
      case 'user': {
        const text = cleanUserText(item.text);
        if (!text) return;
        if (item.ts && item.ts.slice(0, 16) !== lastUserTs.slice(0, 16)) {
          const t = document.createElement('div');
          t.className = 'msg-time';
          t.textContent = formatTime(item.ts);
          list.appendChild(t);
          lastUserTs = item.ts;
        }
        el = document.createElement('div');
        el.className = 'msg-user';
        el.textContent = text;
        break;
      }
      case 'text':
        el = document.createElement('div');
        el.className = 'msg-text';
        // 会話の本文はプロンプトインジェクションで細工されうるので、Markdown の出力は必ず無害化してから入れる
        el.innerHTML = DOMPurify.sanitize(markdown.parse(item.text), { FORBID_TAGS: ['style', 'form', 'input', 'button', 'img', 'svg', 'math', 'video', 'audio'] });
        break;
      case 'tool': {
        el = document.createElement('details');
        el.className = 'msg-tool running';
        el.innerHTML = `<summary><span class="icon">◐</span><span class="name"></span><span class="target"></span></summary><pre class="input"></pre>`;
        el.querySelector('.name').textContent = item.name;
        el.querySelector('.target').textContent = relPath(item.target || '', getSession(currentId)?.cwd);
        el.querySelector('.input').textContent = item.input || '';
        if (item.id) tools.set(item.id, el);
        break;
      }
      case 'result': {
        const tool = tools.get(item.id);
        if (!tool) return;
        tool.classList.remove('running');
        tool.classList.add(item.error ? 'error' : 'ok');
        tool.querySelector('.icon').textContent = item.error ? '✕' : '✓';
        if (item.text) {
          const pre = document.createElement('pre');
          pre.textContent = item.text;
          tool.appendChild(pre);
        }
        return;
      }
      case 'divider':
        el = document.createElement('div');
        el.className = 'msg-divider';
        el.textContent = item.text;
        break;
      default:
        return;
    }
    list.appendChild(el);
  }

  /** Swift からの会話データ */
  function receive({ id, items, reset, missing }) {
    if (id !== currentId) return;
    const stick = reset || nearBottom();
    if (reset) {
      list.innerHTML = '';
      tools = new Map();
      lastUserTs = '';
      if (missing) {
        list.innerHTML = '<div class="note">このセッションの会話ログが見つかりません</div>';
        return;
      }
      if (!items.length) list.innerHTML = '<div class="note">まだ会話がありません</div>';
    } else {
      list.querySelector('.note')?.remove();
    }
    for (const item of items) appendItem(item);
    if (stick) requestAnimationFrame(scrollToBottom);
    else if (items.length) jump.hidden = false;
  }

  return {
    open,
    close,
    receive,
    refreshHeader,
    get currentId() {
      return currentId;
    },
    set onChange(fn) {
      onChange = fn;
    },
  };
}
