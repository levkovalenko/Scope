'use strict';
// A single local server per language and snapshot. Only the client initiates
// document requests. Server-initiated edits, commands and registrations are refused.
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function executable(name) {
  const key = name === 'clangd' ? 'SCOPE_CLANGD' : 'SCOPE_RUST_ANALYZER';
  const override = process.env[key];
  const exe = name + (process.platform === 'win32' ? '.exe' : '');
  const embedded = path.join(__dirname, 'native', 'bin', exe);
  if (!override && fs.statSync(embedded, { throwIfNoEntry: false })?.isFile()) return embedded;
  const list = override
    ? [override]
    : (process.env.PATH || '')
        .split(path.delimiter)
        .filter((dir) => path.isAbsolute(dir))
        .map((dir) => path.join(dir, exe));
  return list.find(
    (p) => path.isAbsolute(p) && fs.statSync(p, { throwIfNoEntry: false })?.isFile(),
  );
}
class Server {
  constructor(binary, args, dir, options) {
    this.options = options;
    const env = { ...process.env, CARGO_NET_OFFLINE: 'true', RUSTUP_AUTO_INSTALL: '0' };
    for (const k of [
      'RUSTC_WRAPPER',
      'RUSTC_WORKSPACE_WRAPPER',
      'RUSTFLAGS',
      'CARGO_ENCODED_RUSTFLAGS',
      'RUST_ANALYZER_CONFIG',
      'CLANGD_FLAGS',
      'CPATH',
      'CPLUS_INCLUDE_PATH',
      'NODE_OPTIONS',
      'NODE_PATH',
    ])
      delete env[k];
    this.child = spawn(binary, args, {
      cwd: dir,
      env,
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.next = 0;
    this.pending = new Map();
    let buffer = Buffer.alloc(0);
    this.child.stderr.resume();
    this.child.on('error', (e) => this.fail(e));
    this.child.on('exit', (code) => this.fail(new Error('server exit ' + code)));
    this.child.stdin.on('error', (e) => this.fail(e));
    this.child.stdout.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        while (buffer.length) {
          const end = buffer.indexOf('\r\n\r\n');
          if (end < 0) break;
          const size = Number(
            /Content-Length:\s*(\d+)/i.exec(buffer.toString('ascii', 0, end))?.[1],
          );
          if (!Number.isSafeInteger(size) || size > 32 * 1024 * 1024) throw Error('LSP frame');
          if (buffer.length < end + 4 + size) break;
          const message = JSON.parse(buffer.toString('utf8', end + 4, end + 4 + size));
          buffer = buffer.subarray(end + 4 + size);
          this.receive(message);
        }
      } catch (err) {
        this.fail(err);
        this.child.kill();
      }
    });
  }
  fail(err) {
    this.error = err;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
  send(data) {
    if (this.error) throw this.error;
    const body = JSON.stringify({ jsonrpc: '2.0', ...data });
    this.child.stdin.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
  }
  notify(method, params) {
    this.send({ method, params });
  }
  receive(m) {
    if (m.method) {
      if (m.method === 'experimental/serverStatus') this.ready = m.params.quiescent;
      if (m.id == null) return;
      if (m.method === 'workspace/configuration') {
        this.send({ id: m.id, result: m.params.items.map(() => this.options) });
      } else if (m.method === 'window/workDoneProgress/create') {
        this.send({ id: m.id, result: null });
      } else this.send({ id: m.id, error: { code: -32601, message: 'Unsupported request' } });
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (m.error) p.reject(Object.assign(Error(m.error.message), { code: m.error.code }));
    else p.resolve(m.result);
  }
  request(method, params, timeout = 15000) {
    const id = ++this.next;
    let timer;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error('LSP timeout ' + method));
      }, timeout);
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    }).finally(() => {
      clearTimeout(timer);
      this.pending.delete(id);
    });
  }
  async start(dir, rust) {
    const rootUri = pathToFileURL(dir).href;
    await this.request(
      'initialize',
      {
        processId: process.pid,
        rootUri,
        workspaceFolders: [{ name: 'snapshot', uri: rootUri }],
        capabilities: {
          general: { positionEncodings: ['utf-16'] },
          textDocument: {
            definition: { linkSupport: true },
            hover: { contentFormat: ['markdown', 'plaintext'] },
          },
          experimental: { serverStatusNotification: true },
        },
        initializationOptions: this.options,
      },
      30000,
    );
    this.notify('initialized', {});
    if (rust) {
      // Wait until the crate graph is loaded. A premature definition request
      // looks exactly like an unknown symbol.
      for (let i = 0; i < 300 && !this.ready && !this.error; i++) await delay(50);
      if (!this.ready) throw this.error || Error('rust-analyzer did not load the project');
    }
  }
  async open(file, rust) {
    this.notify('textDocument/didOpen', {
      textDocument: {
        uri: file.uri,
        version: 1,
        languageId: rust ? 'rust' : 'cpp',
        text: file.text,
      },
    });
    await this.request('textDocument/documentSymbol', { textDocument: { uri: file.uri } }, 25000);
  }
  async lookup(method, f, pos) {
    for (let i = 0; ; i++) {
      try {
        return await this.request('textDocument/' + method, {
          textDocument: { uri: f.uri },
          position: pos,
        });
      } catch (e) {
        if (i >= 3 || ![-32801, -32800, -32802].includes(e.code)) throw e;
        await delay(50 * (i + 1));
      }
    }
  }
  async stop() {
    try {
      await this.request('shutdown', null, 1000);
      this.notify('exit');
    } catch {}
    this.child.stdin.end();
    if (this.child.exitCode == null && this.child.pid) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.child.kill();
          resolve();
        }, 650);
        this.child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}
module.exports = { Server, executable };
