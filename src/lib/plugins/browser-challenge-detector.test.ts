import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import detector from "./browser-challenge-detector.js?raw";

function runDetectorWithControl(label: string, visible: boolean): string | null {
  const control = {
    getAttribute: (name: string) => (name === "aria-label" ? label : null),
    getClientRects: () => (visible ? [{ width: 44, height: 44 }] : []),
  };
  return runInNewContext(
    `(function () { var detect = ${detector}; return detect(); })()`,
    {
      document: {
        title: "Chapter",
        body: { innerText: "Chapter" },
        querySelector: () => null,
        querySelectorAll: (selector: string) =>
          selector === "button[aria-label], [role='slider'][aria-label]"
            ? [control]
            : [],
      },
      window: {
        getComputedStyle: () => ({
          display: "block",
          visibility: "visible",
          opacity: "1",
        }),
      },
    },
  );
}

describe("browser challenge detection", () => {
  it.each([true, false])(
    "detects the observed puzzle control only when visible: %s",
    (visible) => {
      const label = "\uD37C\uC990 \uC2AC\uB77C\uC774\uB354";
      expect(runDetectorWithControl(label, visible)).toBe(visible ? "captcha" : null);
    },
  );

  it.each([
    "Puzzle slider",
    "Slider puzzle",
    "Slide to verify",
    "Drag to verify",
    "\uD37C\uC990\uC2AC\uB77C\uC774\uB354",
    "\uC2AC\uB77C\uC774\uB4DC \uD37C\uC990",
    "\uBCF4\uC548\uBB38\uC790",
    "\uC790\uB3D9\uC785\uB825\uBC29\uC9C0",
    "\u30D1\u30BA\u30EB\u30B9\u30E9\u30A4\u30C0\u30FC",
    "\u6ED1\u52A8\u9A8C\u8BC1",
  ])("detects localized puzzle/captcha slider label '%s' when visible", (label) => {
    expect(runDetectorWithControl(label, true)).toBe("captcha");
    expect(runDetectorWithControl(label, false)).toBeNull();
  });

  it.each(["Font size", "Reader progress", "Volume slider"])(
    "does not false-positive on normal slider label '%s'",
    (label) => {
      expect(runDetectorWithControl(label, true)).toBeNull();
    },
  );
});
