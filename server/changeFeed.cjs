// Tells every open window that the store has changed. Each committed write raises the revision; windows
// listen on GET /api/pos/changes (server-sent events) and reload what they show when it moves past what
// they have. The epoch identifies this run of the server, because the revision restarts with it.

const epoch = `${Date.now()}-${process.pid}`;
let revision = 0;
const listeners = new Set();

function current() {
  return { epoch, revision };
}

const message = () => `data: ${JSON.stringify(current())}\n\n`;

// Call only after the transaction has committed
function recordChange() {
  revision++;
  listeners.forEach(res => res.write(message()));
  return current();
}

// The current revision is sent on connecting, so a window that was disconnected learns what it missed
function subscribe(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.write(message());
  listeners.add(res);
  const drop = () => listeners.delete(res);
  req.on('close', drop);
  res.on('error', drop);
}

module.exports = { current, recordChange, subscribe };
