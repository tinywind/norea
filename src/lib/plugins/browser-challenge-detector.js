/*
 * Browser-challenge heuristic shared by the WebView snapshot script
 * (src/lib/plugins/shims.ts) and the desktop scraper host
 * (src-tauri/src/scraper/desktop.rs, via include_str!). Both embed this file
 * verbatim, so it must stay a single ES5 function expression with no imports.
 */
(function () {
  var BODY_TEXT_LIMIT = 12000;
  var CLOUDFLARE_EVIDENCE_SELECTOR =
    "script[src*='/cdn-cgi/challenge-platform/'], " +
    "link[href*='/cdn-cgi/challenge-platform/'], [data-ray], #cf-error-details";
  var CLOUDFLARE_SELECTORS = [
    "#challenge-running",
    "#cf-challenge-running",
    "#challenge-stage",
    "form#challenge-form",
    ".cf-browser-verification",
    ".cf-turnstile",
    "iframe[src*='challenges.cloudflare.com']",
  ];
  var CAPTCHA_SELECTORS = [
    "iframe[src*='recaptcha']",
    "iframe[src*='hcaptcha']",
    "iframe[src*='captcha']",
    ".g-recaptcha",
    ".h-captcha",
    ".geetest_panel",
    ".geetest_holder",
    "[class*='captcha-slider']",
    "[class*='slider-captcha']",
    "[class*='puzzle-captcha']",
    "#tcaptcha_iframe_dy",
    ".tcaptcha-transform",
    ".secsdk-captcha-drag-icon",
  ];

  function isVisible(element) {
    if (!element || typeof element.getClientRects !== "function") return false;
    if (element.hidden || element.getAttribute("aria-hidden") === "true")
      return false;
    try {
      var style = window.getComputedStyle(element);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse" ||
        Number(style.opacity) === 0
      ) {
        return false;
      }
    } catch (error) {}
    var rects = element.getClientRects();
    for (var rectIndex = 0; rectIndex < rects.length; rectIndex += 1) {
      if (
        Number(rects[rectIndex].width) > 0 &&
        Number(rects[rectIndex].height) > 0
      ) {
        return true;
      }
    }
    return false;
  }

  function hasVisibleSelector(selectors) {
    for (var index = 0; index < selectors.length; index += 1) {
      var elements = document.querySelectorAll(selectors[index]);
      for (
        var elementIndex = 0;
        elementIndex < elements.length;
        elementIndex += 1
      ) {
        if (isVisible(elements[elementIndex])) return true;
      }
    }
    return false;
  }

  var title = (document.title || "").toLowerCase();
  var body = ((document.body && document.body.innerText) || "").toLowerCase();
  if (body.length > BODY_TEXT_LIMIT) body = body.slice(0, BODY_TEXT_LIMIT);
  var hasCloudflareEvidence =
    document.querySelector(CLOUDFLARE_EVIDENCE_SELECTOR) !== null ||
    /cloudflare ray id|cf-ray|cf-chl/.test(body);
  var hasChallengeText =
    /just a moment|attention required/.test(title) ||
    /checking if the site connection is secure|verify you are human|enable javascript and cookies to continue|sorry, you have been blocked/.test(
      body,
    );
  if (
    hasVisibleSelector(CLOUDFLARE_SELECTORS) ||
    (hasCloudflareEvidence && hasChallengeText)
  ) {
    return "cloudflare";
  }
  if (hasVisibleSelector(CAPTCHA_SELECTORS)) {
    return "captcha";
  }
  var controls = document.querySelectorAll(
    "button[aria-label], [role='slider'][aria-label]",
  );
  for (
    var controlIndex = 0;
    controlIndex < controls.length;
    controlIndex += 1
  ) {
    var control = controls[controlIndex];
    if (
      /captcha|puzzle\s*slider|slider\s*puzzle|slide\s+to\s+verify|drag\s+to\s+verify|\uD37C\uC990\s*\uC2AC\uB77C\uC774\uB354|\uC2AC\uB77C\uC774\uB4DC\s*\uD37C\uC990|\uCEA1\uCC28|\uBCF4\uC548\s*\uBB38\uC790|\uC790\uB3D9\s*\uC785\uB825\s*\uBC29\uC9C0|\u30D1\u30BA\u30EB\s*\u30B9\u30E9\u30A4\u30C0\u30FC|\u6ED1\u52A8\u9A8C\u8BC1|\u6ED1\u5757\u9A8C\u8BC1|\u62D6\u52A8\u6ED1\u5757/i.test(
        control.getAttribute("aria-label") || "",
      ) &&
      isVisible(control)
    ) {
      return "captcha";
    }
  }
  return null;
});
