/**
 * Firebase Cloud Functions v2 — 가족관리 앱 서버 측 AI 프록시 (Secret Manager 연동)
 *
 * 배포 전 필수 설정:
 * 1) firebase functions:secrets:set OPENAI_API_KEY
 * 2) firebase functions:secrets:set GEMINI_API_KEY
 * 3) firebase deploy --only functions
 * 4) 프론트엔드(.env / Vercel 환경변수)에 VITE_AI_PROXY_URL=<배포된 aiProxy HTTPS URL> 설정
 *
 * 보안 원칙:
 * - API 키는 브라우저/localStorage/Firestore에 저장하지 않고 Google Secret Manager에서만 주입
 * - Firebase Auth ID Token 검증 + Firestore users/{uid}.role(admin/helper) 권한 검증
 * - 사용자별 분당 요청 제한(Rate Limit) 및 429/5xx 구조화 오류 반환
 */
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");

if (!admin.apps.length) {
  admin.initializeApp();
}

const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");
const GEMINI_API_KEY = defineSecret("GEMINI_API_KEY");

const ALLOWED_OPENAI_MODELS = new Set([
  "gpt-4o-mini",
  "gpt-4o",
  "gpt-4.1-mini",
  "gpt-4.1"
]);
const ALLOWED_GEMINI_MODELS = new Set([
  "gemini-2.5-flash",
  "gemini-2.5-pro",
  "gemini-2.0-flash"
]);

// 간단한 인스턴스 내 분당 레이트 리미트 (프로덕션 대규모 환경에서는 Firestore/Redis 권장)
const rateBuckets = new Map();
const MAX_REQ_PER_MIN = 20;

function checkRateLimit(uid) {
  const now = Date.now();
  const bucket = rateBuckets.get(uid) || [];
  const recent = bucket.filter((ts) => now - ts < 60000);
  if (recent.length >= MAX_REQ_PER_MIN) {
    return false;
  }
  recent.push(now);
  rateBuckets.set(uid, recent);
  return true;
}

exports.aiProxy = onRequest(
  {
    region: "asia-northeast3",
    timeoutSeconds: 60,
    memory: "512MiB",
    cors: true,
    secrets: [OPENAI_API_KEY, GEMINI_API_KEY]
  },
  async (req, res) => {
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method Not Allowed", errorCode: "METHOD_NOT_ALLOWED" });
    }

    // 1. Firebase Auth ID Token 검증
    const authHeader = String(req.headers.authorization || "");
    const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!idToken) {
      return res.status(401).json({ error: "인증 토큰이 필요합니다.", errorCode: "UNAUTHENTICATED" });
    }

    let decoded;
    try {
      decoded = await admin.auth().verifyIdToken(idToken);
    } catch (err) {
      return res.status(401).json({ error: "유효하지 않은 인증 토큰입니다.", errorCode: "INVALID_TOKEN" });
    }

    const uid = decoded.uid;
    if (decoded.firebase?.sign_in_provider === "anonymous") {
      return res.status(403).json({ error: "익명 계정은 AI 기능을 이용할 수 없습니다.", errorCode: "FORBIDDEN_ANONYMOUS" });
    }

    // 2. Firestore 사용자 역할 검증 (admin 또는 AI 열람/편집이 허용된 helper만 허용)
    try {
      const userSnap = await admin.firestore().doc(`users/${uid}`).get();
      const userData = userSnap.exists ? userSnap.data() || {} : {};
      const role = String(userData.role || "");
      const isAllowed = role === "admin" || role === "helper";
      if (!isAllowed) {
        return res.status(403).json({ error: "승인된 가족 구성원만 AI 기능을 사용할 수 있습니다.", errorCode: "FORBIDDEN_ROLE" });
      }
    } catch (err) {
      return res.status(500).json({ error: "사용자 권한 확인 중 오류가 발생했습니다.", errorCode: "ROLE_CHECK_FAILED" });
    }

    // 3. Rate Limit 검사
    if (!checkRateLimit(uid)) {
      res.set("Retry-After", "60");
      return res.status(429).json({ error: "분당 AI 요청 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.", errorCode: "RATE_LIMITED" });
    }

    const {
      provider = "auto",
      openaiModel = "auto",
      geminiModel = "auto",
      promptText = "",
      imagePart = null,
      temperature = 0.5,
      expectObject = false
    } = req.body || {};

    if (!String(promptText || "").trim()) {
      return res.status(400).json({ error: "promptText가 비어 있습니다.", errorCode: "INVALID_ARGUMENT" });
    }

    const callOpenAi = async () => {
      const key = String(OPENAI_API_KEY.value() || "").trim();
      if (!key) throw Object.assign(new Error("서버 OpenAI 키 미설정"), { status: 503, errorCode: "SERVER_KEY_MISSING" });
      const model = ALLOWED_OPENAI_MODELS.has(openaiModel)
        ? openaiModel
        : imagePart
        ? "gpt-4o"
        : "gpt-4o-mini";

      const userContent = [{ type: "text", text: String(promptText) }];
      if (imagePart?.base64 && imagePart?.mimeType) {
        userContent.push({
          type: "image_url",
          image_url: { url: `data:${imagePart.mimeType};base64,${imagePart.base64}`, detail: "high" }
        });
      }
      const upstream = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          temperature: Number(temperature) || 0.5,
          response_format: expectObject ? { type: "json_object" } : undefined,
          messages: [
            {
              role: "system",
              content: expectObject
                ? "You are an expert Korean OCR & culinary AI. Output ONLY a valid JSON object. No markdown fences."
                : "You are an expert Korean culinary & OCR AI. Output ONLY a valid JSON array. No markdown fences."
            },
            { role: "user", content: imagePart ? userContent : String(promptText) }
          ]
        })
      });
      const json = await upstream.json().catch(() => ({}));
      if (!upstream.ok) {
        const retryAfter = upstream.headers.get("retry-after");
        if (retryAfter) res.set("Retry-After", retryAfter);
        throw Object.assign(new Error(json?.error?.message || `OpenAI HTTP ${upstream.status}`), {
          status: upstream.status,
          errorCode: `OPENAI_${upstream.status}`
        });
      }
      return {
        text: json?.choices?.[0]?.message?.content || "",
        provider: "openai",
        modelUsed: model
      };
    };

    const callGemini = async () => {
      const key = String(GEMINI_API_KEY.value() || "").trim();
      if (!key) throw Object.assign(new Error("서버 Gemini 키 미설정"), { status: 503, errorCode: "SERVER_KEY_MISSING" });
      const model = ALLOWED_GEMINI_MODELS.has(geminiModel) ? geminiModel : "gemini-2.5-flash";
      const parts = [{ text: String(promptText) }];
      if (imagePart?.base64 && imagePart?.mimeType) {
        parts.push({ inlineData: { mimeType: imagePart.mimeType, data: imagePart.base64 } });
      }
      const upstream = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: {
              temperature: Number(temperature) || 0.5,
              responseMimeType: "application/json"
            }
          })
        }
      );
      const json = await upstream.json().catch(() => ({}));
      if (!upstream.ok) {
        const retryAfter = upstream.headers.get("retry-after");
        if (retryAfter) res.set("Retry-After", retryAfter);
        throw Object.assign(new Error(json?.error?.message || `Gemini HTTP ${upstream.status}`), {
          status: upstream.status,
          errorCode: `GEMINI_${upstream.status}`
        });
      }
      return {
        text: json?.candidates?.[0]?.content?.parts?.[0]?.text || "",
        provider: "gemini",
        modelUsed: model
      };
    };

    try {
      let result;
      if (provider === "openai") {
        result = await callOpenAi();
      } else if (provider === "gemini") {
        result = await callGemini();
      } else if (imagePart) {
        try { result = await callGemini(); } catch { result = await callOpenAi(); }
      } else {
        try { result = await callOpenAi(); } catch { result = await callGemini(); }
      }
      return res.status(200).json(result);
    } catch (err) {
      const status = Number(err?.status) || 502;
      return res.status(status).json({
        error: err?.message || "AI 프록시 호출 실패",
        errorCode: err?.errorCode || `UPSTREAM_${status}`
      });
    }
  }
);