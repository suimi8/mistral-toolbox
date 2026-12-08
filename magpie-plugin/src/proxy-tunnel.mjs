/**
 * proxy-tunnel.mjs — 零第三方依赖通用代理协议解析与隧道连接器
 *
 * 支持代理协议：
 *   - http://[user:pass@]host:port
 *   - https://[user:pass@]host:port      (TLS 加密 HTTP CONNECT 隧道)
 *   - socks5:// / socks5h:// / socks://  (RFC 1928 + RFC 1929 用户名密码认证，域名走远程 DNS 解析)
 *   - socks4:// / socks4a://             (IPv4 与 4a 远程域名)
 *   - 简写格式：host:port、user:pass@host:port、host:port:user:pass
 *
 * 兼容标准服务器环境变量：MISTRAL_PROXY / ALL_PROXY / HTTPS_PROXY / HTTP_PROXY（及小写形式）与 NO_PROXY。
 * 兼容 Node >= 18 与 Bun，零第三方依赖。
 */

import net from 'node:net';
import tls from 'node:tls';

const DEFAULT_PORTS = {
  'http:': 80,
  'https:': 443,
  'socks5:': 1080,
  'socks5h:': 1080,
  'socks4:': 1080,
  'socks4a:': 1080,
};

/**
 * 将各种代理写法标准化为合法 URL；空值返回 null。
 * @param {string|null|undefined} raw
 * @returns {string|null}
 */
export function normalizeProxyUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;

  // socks:// 统一视作 socks5h://（远程 DNS 解析，兼容 curl_cffi 与服务器代理）
  if (/^socks:\/\//i.test(s)) {
    s = 'socks5h://' + s.slice('socks://'.length);
  }

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    // 识别 host:port:user:pass（常见住宅/机房代理面板导出格式，允许密码含 @ 或 :）
    const m4 = s.match(/^([^:@\s]+):(\d{1,5}):([^:\s]+):(.+)$/);
    if (m4) {
      const [, h, p, u, pw] = m4;
      s = `http://${encodeURIComponent(u)}:${encodeURIComponent(pw)}@${h}:${p}`;
    } else {
      s = 'http://' + s;
    }
  }

  const u = new URL(s);
  if (!DEFAULT_PORTS[u.protocol]) {
    throw new Error(`不支持的代理协议: ${u.protocol.replace(/:$/, '')}（支持 http / https / socks5 / socks5h / socks4 / socks4a）`);
  }
  if (!u.hostname) throw new Error(`代理地址缺少主机名: ${raw}`);
  return u.toString();
}

/**
 * 解析标准代理 URL。
 * @param {string} raw
 */
export function parseProxyUrl(raw) {
  const normalized = normalizeProxyUrl(raw);
  if (!normalized) return null;
  const u = new URL(normalized);
  return {
    url: normalized,
    protocol: u.protocol,
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: Number(u.port || DEFAULT_PORTS[u.protocol] || 80),
    username: u.username ? decodeURIComponent(u.username) : '',
    password: u.password ? decodeURIComponent(u.password) : '',
  };
}

function shouldBypassNoProxy(targetHost, noProxyRaw) {
  if (!targetHost || !noProxyRaw) return false;
  const host = String(targetHost).toLowerCase();
  const list = String(noProxyRaw).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  for (const rule of list) {
    if (rule === '*') return true;
    const clean = rule.replace(/:\d+$/, '').replace(/^\./, '');
    if (!clean) continue;
    if (host === clean || host.endsWith('.' + clean)) return true;
  }
  return false;
}

/**
 * 按优先级解析代理：显式参数 > MISTRAL_PROXY > ALL_PROXY > HTTPS_PROXY > HTTP_PROXY。
 */
export function resolveProxyFromEnv(explicitProxy = undefined, targetHost = '') {
  if (explicitProxy === '' || explicitProxy === false || explicitProxy === 'direct') return null;
  if (explicitProxy && explicitProxy !== 'auto') {
    return normalizeProxyUrl(explicitProxy);
  }
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (targetHost && shouldBypassNoProxy(targetHost, noProxy)) return null;

  const candidates = [
    process.env.MISTRAL_PROXY,
    process.env.mistral_proxy,
    process.env.ALL_PROXY,
    process.env.all_proxy,
    process.env.HTTPS_PROXY,
    process.env.https_proxy,
    process.env.HTTP_PROXY,
    process.env.http_proxy,
  ];
  for (const c of candidates) {
    if (c && String(c).trim()) {
      return normalizeProxyUrl(c);
    }
  }
  return null;
}

function createBufferedReader(socket) {
  let buf = Buffer.alloc(0);
  let ended = false;
  let waitResolve = null;
  let waitReject = null;

  const onData = (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    if (waitResolve) {
      const r = waitResolve;
      waitResolve = null;
      waitReject = null;
      r();
    }
  };
  const onEnd = () => {
    ended = true;
    if (waitReject) {
      const r = waitReject;
      waitResolve = null;
      waitReject = null;
      r(new Error('代理连接提前关闭'));
    }
  };
  const onErr = (err) => {
    ended = true;
    if (waitReject) {
      const r = waitReject;
      waitResolve = null;
      waitReject = null;
      r(err);
    }
  };

  socket.on('data', onData);
  socket.once('end', onEnd);
  socket.once('close', onEnd);
  socket.once('error', onErr);

  return {
    async readExact(n) {
      while (buf.length < n) {
        if (ended) throw new Error('代理连接提前断开');
        await new Promise((res, rej) => {
          waitResolve = res;
          waitReject = rej;
        });
      }
      const out = buf.subarray(0, n);
      buf = buf.subarray(n);
      return out;
    },
    async readUntil(markerBuf, maxBytes = 8192) {
      while (true) {
        const idx = buf.indexOf(markerBuf);
        if (idx >= 0) {
          const out = buf.subarray(0, idx + markerBuf.length);
          buf = buf.subarray(idx + markerBuf.length);
          return out;
        }
        if (buf.length > maxBytes) throw new Error('代理握手响应过长');
        if (ended) throw new Error('代理连接提前关闭');
        await new Promise((res, rej) => {
          waitResolve = res;
          waitReject = rej;
        });
      }
    },
    detach() {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
      socket.off('error', onErr);
      if (buf.length) socket.unshift(buf);
      buf = Buffer.alloc(0);
    },
  };
}

function ipv6ToBuffer(ip) {
  const parts = ip.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    const val = parseInt(groups[i], 16);
    if (!Number.isFinite(val) || val < 0 || val > 0xffff) return null;
    out.writeUInt16BE(val, i * 2);
  }
  return out;
}

const SOCKS5_ERRORS = {
  1: '常规 SOCKS 服务器故障',
  2: '规则集不允许连接',
  3: '网络不可达',
  4: '目标主机不可达',
  5: '连接被目标拒绝',
  6: 'TTL 过期',
  7: '不支持的命令',
  8: '不支持的地址类型',
};

async function handshakeHttpConnect(socket, reader, parsed, targetHost, targetPort) {
  const auth = parsed.username || parsed.password
    ? `Proxy-Authorization: Basic ${Buffer.from(`${parsed.username}:${parsed.password}`).toString('base64')}\r\n`
    : '';
  const hostHdr = targetHost.includes(':') ? `[${targetHost}]` : targetHost;
  socket.write(`CONNECT ${hostHdr}:${targetPort} HTTP/1.1\r\nHost: ${hostHdr}:${targetPort}\r\n${auth}\r\n`);
  const rawHead = (await reader.readUntil(Buffer.from('\r\n\r\n'))).toString('latin1');
  const statusLine = rawHead.split('\r\n')[0] || '';
  if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
    throw new Error(`代理 CONNECT 失败: ${statusLine || '无效响应'}`);
  }
}

async function handshakeSocks5(socket, reader, parsed, targetHost, targetPort) {
  const hasAuth = Boolean(parsed.username || parsed.password);
  socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
  const methodRes = await reader.readExact(2);
  if (methodRes[0] !== 0x05) throw new Error(`SOCKS5 协议版本异常: ${methodRes[0]}`);
  if (methodRes[1] === 0xff) throw new Error('SOCKS5 代理拒绝所有认证方式');

  if (methodRes[1] === 0x02) {
    const uBuf = Buffer.from(parsed.username, 'utf8');
    const pBuf = Buffer.from(parsed.password, 'utf8');
    if (uBuf.length > 255 || pBuf.length > 255) throw new Error('SOCKS5 用户名或密码过长');
    socket.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
    const authRes = await reader.readExact(2);
    if (authRes[1] !== 0x00) throw new Error('SOCKS5 用户名或密码认证失败');
  } else if (methodRes[1] !== 0x00) {
    throw new Error(`SOCKS5 不支持的认证方式: 0x${methodRes[1].toString(16)}`);
  }

  let addrBuf;
  let atyp;
  const ipVer = net.isIP(targetHost);
  if (ipVer === 4) {
    atyp = 0x01;
    addrBuf = Buffer.from(targetHost.split('.').map(Number));
  } else if (ipVer === 6) {
    const v6 = ipv6ToBuffer(targetHost);
    if (!v6) throw new Error(`无效 IPv6 地址: ${targetHost}`);
    atyp = 0x04;
    addrBuf = v6;
  } else {
    const hostBytes = Buffer.from(targetHost, 'utf8');
    if (hostBytes.length > 255) throw new Error('目标域名过长');
    atyp = 0x03;
    addrBuf = Buffer.concat([Buffer.from([hostBytes.length]), hostBytes]);
  }

  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(targetPort, 0);
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addrBuf, portBuf]));

  const repHead = await reader.readExact(4);
  if (repHead[0] !== 0x05) throw new Error(`SOCKS5 响应版本异常: ${repHead[0]}`);
  if (repHead[1] !== 0x00) {
    throw new Error(`SOCKS5 连接失败: ${SOCKS5_ERRORS[repHead[1]] || `错误码 ${repHead[1]}`}`);
  }
  const repAtyp = repHead[3];
  if (repAtyp === 0x01) {
    await reader.readExact(4 + 2);
  } else if (repAtyp === 0x04) {
    await reader.readExact(16 + 2);
  } else if (repAtyp === 0x03) {
    const lenBuf = await reader.readExact(1);
    await reader.readExact(lenBuf[0] + 2);
  } else {
    throw new Error(`SOCKS5 返回未知地址类型: ${repAtyp}`);
  }
}

async function handshakeSocks4(socket, reader, parsed, targetHost, targetPort) {
  const userBuf = Buffer.from(parsed.username || '', 'utf8');
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(targetPort, 0);
  const isV4 = net.isIP(targetHost) === 4;

  let reqBuf;
  if (isV4) {
    const ipBuf = Buffer.from(targetHost.split('.').map(Number));
    reqBuf = Buffer.concat([Buffer.from([0x04, 0x01]), portBuf, ipBuf, userBuf, Buffer.from([0x00])]);
  } else {
    // SOCKS4a: IP 填 0.0.0.1，末尾附加域名
    const hostBuf = Buffer.from(targetHost, 'utf8');
    reqBuf = Buffer.concat([
      Buffer.from([0x04, 0x01]),
      portBuf,
      Buffer.from([0x00, 0x00, 0x00, 0x01]),
      userBuf,
      Buffer.from([0x00]),
      hostBuf,
      Buffer.from([0x00]),
    ]);
  }
  socket.write(reqBuf);
  const rep = await reader.readExact(8);
  if (rep[1] !== 0x5a) {
    throw new Error(`SOCKS4/4a 连接被拒绝 (status=${rep[1]})`);
  }
}

/**
 * 通过任意受支持的代理建立到 targetHost:targetPort 的透明 TCP 隧道。
 * @returns {Promise<net.Socket|tls.TLSSocket>}
 */
export function openProxyTunnel({ proxy, targetHost, targetPort = 443, timeoutMs = 20000, signal = null } = {}) {
  const parsed = parseProxyUrl(proxy);
  if (!parsed) return Promise.reject(new Error('缺少代理地址'));
  if (signal?.aborted) {
    return Promise.reject(new Error('代理连接已取消'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let socket = null;
    let reader = null;
    let timer = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { reader?.detach(); } catch {}
      try { socket?.destroy(); } catch {}
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onAbort = () => fail(new Error('代理连接已取消'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => fail(new Error(`代理连接超时 (${timeoutMs}ms)`)), timeoutMs);

    const onConnected = async () => {
      try {
        reader = createBufferedReader(socket);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          await handshakeHttpConnect(socket, reader, parsed, targetHost, targetPort);
        } else if (parsed.protocol === 'socks5:' || parsed.protocol === 'socks5h:') {
          await handshakeSocks5(socket, reader, parsed, targetHost, targetPort);
        } else if (parsed.protocol === 'socks4:' || parsed.protocol === 'socks4a:') {
          await handshakeSocks4(socket, reader, parsed, targetHost, targetPort);
        } else {
          throw new Error(`不支持的代理协议: ${parsed.protocol}`);
        }
        if (settled) return;
        settled = true;
        cleanup();
        reader.detach();
        socket.setTimeout(0);
        resolve(socket);
      } catch (err) {
        fail(err);
      }
    };

    if (parsed.protocol === 'https:') {
      socket = tls.connect({
        host: parsed.host,
        port: parsed.port,
        servername: parsed.host,
      }, onConnected);
    } else {
      socket = net.connect(parsed.port, parsed.host, onConnected);
    }
    socket.once('error', (e) => fail(new Error(`代理连接失败: ${e.message}`)));
  });
}
