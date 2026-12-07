// AI provider 的可替換實作，以及它與上游呼叫端（驗證碼辨識、交易分類）的相容性。
import { describe, expect, it } from "vitest";
import {
  buildAiClassificationRequest,
  isAiQuotaExceededError,
  isTransientAiError,
  readAiClassificationAnswer,
  AI_CLASSIFICATION_MODEL,
} from "../../apps/worker/src/features/classification/ai-classifier";
import {
  recognizeNumericCaptcha,
  ValidateNumberOcrUnavailableError,
} from "../../apps/worker/src/features/ocr/service";
import {
  createAiBinding,
  readClassificationAnswers,
  type AiConfig,
} from "../src/ai/binding";
import { loadConfig } from "../src/config";

const BASE: AiConfig = {
  provider: "openai",
  baseUrl: "http://ollama:11434/v1/",
  apiKey: "sk-test-key-000000",
  visionModel: "vision-model",
  classificationModel: "text-model",
  timeoutMs: 5_000,
  allowFinancialData: false,
  captchaEnabled: true,
  maxTokensParameter: "max_tokens",
};

const CATEGORIES = [
  { id: "food", label: "餐飲", isSystem: true },
  { id: "transport", label: "交通", isSystem: true },
  { id: "transfer", label: "轉帳", isSystem: true },
  { id: "other", label: "其他", isSystem: true },
];

const TRANSACTION = {
  date: "2026-12-01",
  accountType: "credit",
  amount: -120,
  currency: "TWD",
  description: "全家便利商店",
  counterparty: null,
};

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer;

function recordingFetch(
  reply: (body: Record<string, unknown>) => unknown,
  status = 200,
) {
  const calls: {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    return new Response(JSON.stringify(reply(body)), { status });
  };
  return { calls, fetchImpl };
}

describe("AI provider：停用模式", () => {
  it("不發出任何網路請求；驗證碼回報服務無法使用，分類以額度用完的方式暫停", async () => {
    const { calls, fetchImpl } = recordingFetch(() => ({}));
    const ai = createAiBinding({ ...BASE, provider: "disabled" }, fetchImpl);

    await expect(
      recognizeNumericCaptcha(ai, PNG, "image/png", 6),
    ).rejects.toBeInstanceOf(ValidateNumberOcrUnavailableError);
    const request = buildAiClassificationRequest(TRANSACTION, CATEGORIES);
    const error = await ai
      .run(AI_CLASSIFICATION_MODEL as never, request as never)
      .catch((reason: unknown) => reason);
    // 上游把這種錯誤視為「暫停掃描」，不會把交易永久標成無法分類。
    expect(isAiQuotaExceededError(error)).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("預設設定就是停用，且不允許傳送財務資料", () => {
    const config = loadConfig({
      ALLSET_DATA_DIR: "./d",
      ALLSET_SECRETS_DIR: "./s",
    });
    expect(config.ai.provider).toBe("disabled");
    expect(config.ai.allowFinancialData).toBe(false);
  });
});

describe("AI provider：OpenAI-compatible", () => {
  it("驗證碼辨識沿用上游的 prompt，只把模型換成設定值", async () => {
    const { calls, fetchImpl } = recordingFetch(() => ({
      choices: [{ message: { content: "482913" }, finish_reason: "stop" }],
    }));
    const ai = createAiBinding(BASE, fetchImpl);
    const result = await recognizeNumericCaptcha(ai, PNG, "image/png", 6);
    expect(result.number).toBe("482913");

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe("http://ollama:11434/v1/chat/completions");
    expect(call!.headers.Authorization).toBe("Bearer sk-test-key-000000");
    expect(call!.body.model).toBe("vision-model");
    expect(call!.body.temperature).toBe(0);
    expect(call!.body.max_tokens).toBe(16);
    const content = (
      call!.body.messages as {
        content: { type: string; text?: string; image_url?: { url: string } }[];
      }[]
    )[0]!.content;
    expect(content[0]!.text).toContain("Read the 6 digits in this CAPTCHA");
    expect(content[1]!.image_url!.url).toMatch(/^data:image\/png;base64,/);
  });

  it("未明確允許時，交易資料不會送給模型", async () => {
    const { calls, fetchImpl } = recordingFetch(() => ({}));
    const ai = createAiBinding(BASE, fetchImpl);
    const request = buildAiClassificationRequest(TRANSACTION, CATEGORIES);
    const error = await ai
      .run(AI_CLASSIFICATION_MODEL as never, request as never)
      .catch((reason: unknown) => reason);
    expect(isAiQuotaExceededError(error)).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("允許後，分類結果可被上游的 readAiClassificationAnswer 讀取", async () => {
    const { calls, fetchImpl } = recordingFetch(() => ({
      choices: [
        {
          message: {
            content:
              '```json\n{"answers":{"category":{"probabilities":{"food":0.1,"shopping":8,"transport":0.1,"not-offered":5}}}}\n```',
          },
        },
      ],
    }));
    const ai = createAiBinding(
      { ...BASE, allowFinancialData: true },
      fetchImpl,
    );
    const request = buildAiClassificationRequest(TRANSACTION, CATEGORIES);
    const response = await ai.run(
      AI_CLASSIFICATION_MODEL as never,
      request as never,
    );
    const offered = Object.keys(request.questions.category.criteria);
    const answer = readAiClassificationAnswer(response, offered);
    // 題目沒有提供的選項被丟棄，其餘正規化後總和為 1。
    expect(answer.categoryId).toBe(
      offered.includes("shopping") ? "shopping" : "food",
    );
    expect(answer.probability).toBeLessThanOrEqual(1);

    const sent = calls[0]!.body;
    expect(sent.model).toBe("text-model");
    const serialized = JSON.stringify(sent);
    expect(serialized).toContain("全家便利商店");
    // 送出的內容只有交易描述與選項，沒有任何憑證欄位。
    expect(serialized).not.toMatch(/password|cookie|otp|encrypted_config/i);
    expect(
      (sent.messages as { role: string; content: string }[])[0]!.content,
    ).toContain("不可信的資料");
  });

  it("模型回傳非 JSON 或缺少題目時，機率為空而不是丟出誤導性的結果", () => {
    const request = buildAiClassificationRequest(TRANSACTION, CATEGORIES);
    expect(() =>
      readClassificationAnswers("sorry, I cannot help", request),
    ).toThrow();
    expect(
      readClassificationAnswers('{"answers":{}}', request).answers.category,
    ).toEqual({ probabilities: {} });
  });

  it("逾時與 5xx 被上游視為暫時性錯誤（會重試），4xx 不是；錯誤訊息不含回應內容", async () => {
    const timeout = createAiBinding(
      { ...BASE, allowFinancialData: true },
      async () => {
        throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
      },
    );
    const request = buildAiClassificationRequest(TRANSACTION, CATEGORIES);
    expect(
      isTransientAiError(
        await timeout
          .run("m" as never, request as never)
          .catch((reason: unknown) => reason),
      ),
    ).toBe(true);

    const overloaded = createAiBinding(
      { ...BASE, allowFinancialData: true },
      recordingFetch(() => ({ echo: "全家便利商店" }), 503).fetchImpl,
    );
    const overloadedError = (await overloaded
      .run("m" as never, request as never)
      .catch((reason: unknown) => reason)) as Error;
    expect(isTransientAiError(overloadedError)).toBe(true);
    expect(overloadedError.message).not.toContain("全家便利商店");

    const rejected = createAiBinding(
      { ...BASE, allowFinancialData: true },
      recordingFetch(() => ({}), 400).fetchImpl,
    );
    expect(
      isTransientAiError(
        await rejected
          .run("m" as never, request as never)
          .catch((reason: unknown) => reason),
      ),
    ).toBe(false);
  });
});

describe("AI 設定", () => {
  const dirs = { ALLSET_DATA_DIR: "./d", ALLSET_SECRETS_DIR: "./s" };

  it("ollama 使用其 OpenAI-compatible 端點", () => {
    const { ai } = loadConfig({
      ...dirs,
      AI_PROVIDER: "ollama",
      AI_VISION_MODEL: "gemma3",
    });
    expect(ai.provider).toBe("openai");
    expect(ai.baseUrl).toBe("http://ollama:11434/v1");
    expect(ai.apiKey).toBeUndefined();
  });

  it("openai 必須提供 AI_BASE_URL；未知的 provider 拒絕啟動", () => {
    expect(() => loadConfig({ ...dirs, AI_PROVIDER: "openai" })).toThrow(
      /AI_BASE_URL/,
    );
    expect(() => loadConfig({ ...dirs, AI_PROVIDER: "magic" })).toThrow(
      /AI_PROVIDER/,
    );
  });
});
