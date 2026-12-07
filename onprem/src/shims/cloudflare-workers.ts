// `cloudflare:workers` 的地端替代品。上游只使用 DurableObject 基底類別；
// 實例由 platform/durable-objects.ts 的本機 namespace 建立。
export class DurableObject<TEnv = unknown> {
  protected readonly ctx: DurableObjectState;
  protected readonly env: TEnv;

  constructor(ctx: DurableObjectState, env: TEnv) {
    this.ctx = ctx;
    this.env = env;
  }
}
