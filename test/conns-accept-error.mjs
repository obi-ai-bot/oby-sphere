// For the tests of #215, loaded into a relay's or a console's process with NODE_OPTIONS=--import:
// on SIGUSR2, each server listening in that process fails to accept a connection, as when the
// process is out of file descriptors (accept EMFILE). Node reports that the way this does: its
// listening handle's onconnection gets libuv's error code, and the server emits 'error' with it,
// which ends the process when nothing listens for it. Nothing else changes.
import net from 'node:net';
import os from 'node:os';

const listening = new Set();
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  this.once('listening', () => listening.add(this));
  this.once('close', () => listening.delete(this));
  return listen.apply(this, args);
};
process.on('SIGUSR2', () => {
  for (const s of listening) s._handle?.onconnection?.(-os.constants.errno.EMFILE);
});
