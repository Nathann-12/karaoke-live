class AudioTransport {
  constructor(socket, onBackpressure) {
    this.socket = socket;
    this.onBackpressure = onBackpressure;
    this.failed = false;
  }
  send(packet) {
    if (this.failed || this.socket.readyState !== 1) return false;
    if (this.socket.bufferedAmount > 512 * 1024) {
      this.failed = true;
      this.onBackpressure();
      return false;
    }
    this.socket.send(packet);
    return true;
  }
}
if (typeof module !== 'undefined') module.exports = { AudioTransport };
