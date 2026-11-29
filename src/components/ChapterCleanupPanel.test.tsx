import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@mantine/core", async () => {
  const React = await import("react");
  const wrap = (tag: string) => ({ children }: { children?: React.ReactNode }) => React.createElement(tag, null, children);
  return {
    Modal: ({ opened, children }: { opened: boolean; children: React.ReactNode }) => opened ? React.createElement("section", null, children) : null,
    Alert: wrap("aside"), Box: wrap("div"), Group: wrap("div"), Stack: wrap("div"), Text: wrap("span"),
    Select: ({ label, data, value }: { label: string; data: { value: string; label: string }[]; value: string }) =>
      React.createElement("label", null, label, React.createElement("select", { value, readOnly: true }, data.map(item => React.createElement("option", { key: item.value, value: item.value }, item.label)))),
    SegmentedControl: ({ "aria-label": ariaLabel, data, value }: { "aria-label"?: string; data: { value: string; label: string }[]; value: string }) =>
      React.createElement(
        "div",
        { role: "radiogroup", "aria-label": ariaLabel, "data-value": value },
        data.map(item => React.createElement("span", { key: item.value, role: "radio", "aria-checked": item.value === value }, item.label)),
      ),
    MultiSelect: wrap("div"),
    Button: ({ children, disabled }: { children: React.ReactNode; disabled?: boolean }) => React.createElement("button", { disabled }, children),
  };
});
vi.mock("../lib/tasks/chapter-cleanup", () => ({ enqueueChapterCleanup: vi.fn() }));
vi.mock("../lib/chapter-cleanup", () => ({ previewChapterCleanup: vi.fn() }));
vi.mock("../db/queries/category", () => ({ listCategories: vi.fn(), UNCATEGORIZED_CATEGORY_ID: -1 }));
const backNavigation = vi.hoisted(() => vi.fn());
vi.mock("../lib/android-back-navigation", () => ({ useOverlayBackNavigation: backNavigation }));

import { ChapterCleanupPanel } from "./ChapterCleanupPanel";

describe("ChapterCleanupPanel", () => {
  it("shows the four server choices, reading and category filters before any preview", () => {
    const html = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><ChapterCleanupPanel opened onClose={() => {}} /></QueryClientProvider>);
    expect(html).toContain("Chapter exists on server");
    expect(html).toContain("Server has at least as much as this device");
    expect(html).toContain("Server has everything on this device");
    expect(html).toContain("Don&#x27;t check the server");
    expect(html.match(/<select\b/g)).toHaveLength(1);
    expect(html).toContain('role="radiogroup" aria-label="Reading status"');
    expect(html).toContain('role="radiogroup" aria-label="Categories"');
    expect(html).toContain("Read chapters");
    expect(html).toContain("All chapters");
    expect(html).toContain("Selected categories");
    expect(html).toContain("Conditions:");
    expect(html).toContain("Preview");
    expect(html).not.toContain("Delete downloaded files");
    expect(html).not.toContain("Delete from server");
  });

  it("closes on Android Back instead of leaving the page underneath", () => {
    const onClose = vi.fn();
    renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><ChapterCleanupPanel opened onClose={onClose} /></QueryClientProvider>);
    expect(backNavigation).toHaveBeenCalledWith(true, expect.any(Function));
    backNavigation.mock.calls.at(-1)![1]();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
