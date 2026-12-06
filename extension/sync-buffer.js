class FrameDelay {
  constructor(milliseconds) { this.milliseconds = milliseconds; this.items = []; }
  push(time, frame) { this.items.push({ time, frame }); }
  take(now) {
    let selected = null;
    while (this.items.length && this.items[0].time + this.milliseconds <= now) {
      selected?.close();
      selected = this.items.shift().frame;
    }
    return selected;
  }
  clear() { for (const item of this.items) item.frame.close(); this.items = []; }
}
if (typeof module !== 'undefined') module.exports = { FrameDelay };
