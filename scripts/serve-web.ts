// web/dist をブラウザで確認するための簡易サーバー（開発用）
const root = new URL('../web/dist/', import.meta.url).pathname;
const port = Number(process.env.PORT ?? 5178);
Bun.serve({
  port,
  fetch(req) {
    const path = new URL(req.url).pathname;
    const file = Bun.file(root + (path === '/' ? 'index.html' : path.slice(1)));
    return file.exists().then((ok) => (ok ? new Response(file) : new Response('Not found', { status: 404 })));
  },
});
console.log(`http://localhost:${port}`);
