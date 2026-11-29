/**
 * firebase.js - connects the cascade to Firebase AI Logic hybrid inference.
 *
 * Two separate models, so the app always knows which path answered:
 *   device = ONLY_ON_DEVICE   (Gemini Nano in Chrome; throws if the model is missing)
 *   cloud  = ONLY_IN_CLOUD    (cloud Gemini through Firebase AI Logic; needs App Check)
 *
 * App Check: during `npm run dev` the debug provider is used (register the token printed in the
 * console under Firebase > App Check > Apps > Manage debug tokens; never commit it).
 * A hosted build has no debug mode: set VITE_RECAPTCHA_SITE_KEY to a real provider key, or the
 * cloud path will be rejected for visitors (the on-device path does not use App Check).
 */
import { initializeApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaEnterpriseProvider, ReCaptchaV3Provider } from "firebase/app-check";
import { getAI, getGenerativeModel, GoogleAIBackend, InferenceMode } from "firebase/ai";
import { firebaseConfig } from "./firebaseConfig.js";

export function createFirebase() {
  // must be set before initializeAppCheck.
  // dev: Firebase prints a token to register. Hosted: a visitor opening  /?appcheck=<token>  uses a debug token
  // you registered in Firebase (App Check > Apps > Manage debug tokens). The contest allows debug tokens in submissions.
  let stored = null;
  try { stored = localStorage.getItem("kestrel.appcheck"); } catch {}
  const urlToken = new URLSearchParams(location.search).get("appcheck") || new URLSearchParams(location.hash.slice(1)).get("appcheck") || stored;
  let appCheckMode = "none";
  if (import.meta.env.DEV) { self.FIREBASE_APPCHECK_DEBUG_TOKEN = true; appCheckMode = "dev"; }
  else if (urlToken) { self.FIREBASE_APPCHECK_DEBUG_TOKEN = urlToken; appCheckMode = "link"; }
  const app = initializeApp(firebaseConfig);

  const siteKey = import.meta.env.VITE_RECAPTCHA_SITE_KEY || "debug-placeholder";
  // dev keeps the provider that was verified working with the debug token; a hosted build uses Enterprise
  const Provider = import.meta.env.DEV ? ReCaptchaV3Provider : ReCaptchaEnterpriseProvider;
  initializeAppCheck(app, { provider: new Provider(siteKey), isTokenAutoRefreshEnabled: true });

  const ai = getAI(app, { backend: new GoogleAIBackend() });
  const deviceModel = getGenerativeModel(ai, { mode: InferenceMode.ONLY_ON_DEVICE });
  const cloudModel = getGenerativeModel(ai, { mode: InferenceMode.ONLY_IN_CLOUD });

  const run = (model) => async ({ system, user }) => {
    const result = await model.generateContent(`${system}\n\n${user}`);
    return result.response.text();
  };

  return {
    // must be called from a user gesture (a click), before the first on-device request
    appCheckMode, // "dev" | "link" | "none" (shown on the page so a missing token is obvious)
    initDevice: (onProgress) => deviceModel.initializeDeviceModel(onProgress),
    device: run(deviceModel),
    cloud: run(cloudModel),
  };
}
