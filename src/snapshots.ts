/** Webview 的完整快照可以互相覆盖。传输未完成时只保留最新一份，
 * 发送结果、审批回执和历史查询仍走各自的消息通道。 */
export class Snapshots {
  private sending = false;
  private latest?: object;

  constructor(private readonly post: (snapshot: object) => PromiseLike<boolean>) {}

  clear() { this.latest = undefined; }

  async send(snapshot: object) {
    this.latest = snapshot;
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.latest) {
        const next = this.latest;
        this.latest = undefined;
        try { await this.post(next); }
        catch { /* 关闭或重新加载视图时投递可能被取消。新视图会重新请求快照。 */ }
      }
    } finally { this.sending = false; }
  }
}
