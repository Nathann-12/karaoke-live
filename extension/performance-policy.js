class PerformancePolicy {
  constructor(deadlineMs) { this.deadlineMs=deadlineMs; this.slowCount=0; this.slow=false; }
  add(ms) {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.slowCount = ms > this.deadlineMs ? this.slowCount + 1 : 0;
    this.slow = this.slowCount >= 2;
  }
}
if (typeof module !== 'undefined') module.exports={ PerformancePolicy };
