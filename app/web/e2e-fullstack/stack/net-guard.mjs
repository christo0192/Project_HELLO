/**
 * Loaded into the API process before its own code (node --import): a connection to anything but this machine
 * fails at once. The suite gives the API no provider credentials either; this is the second lock.
 */
import net from 'node:net';

const LOCAL = new Set(['127.0.0.1', '::1', 'localhost']);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = first && typeof first === 'object' ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
  const isPipe = first && typeof first === 'object' ? Boolean(first.path) : typeof first === 'string' && Number.isNaN(Number(first));
  if (!isPipe && host && !LOCAL.has(host)) {
    console.error(`[net-guard] refused a connection to ${host}`);
    process.nextTick(() => this.destroy(Object.assign(new Error(`net-guard: ${host} is not this machine`), { code: 'ECONNREFUSED' })));
    return this;
  }
  return connect.apply(this, args);
};
