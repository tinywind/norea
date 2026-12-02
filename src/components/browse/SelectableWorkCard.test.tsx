import { MantineProvider } from "@mantine/core";
import { load } from "cheerio";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { SelectableWorkCard } from "./SelectableWorkCard";

function render(props: {
  pending?: boolean;
  selected?: boolean;
  selectionMode?: boolean;
  showHoverToggle?: boolean;
} = {}) {
  return load(renderToStaticMarkup(
    <MantineProvider>
      <SelectableWorkCard
        className="norea-source-catalog-card"
        name="Book"
        onOpen={vi.fn()}
        pending={props.pending ?? false}
        selection={{
          onSelect: vi.fn(),
          selected: props.selected ?? false,
          selectionMode: props.selectionMode ?? false,
          showHoverToggle: props.showHoverToggle ?? true,
        }}
      >
        <span>Book</span>
      </SelectableWorkCard>
    </MantineProvider>,
  ));
}

it("keeps a sibling hover select toggle without nested buttons or overflow menus", () => {
  const $ = render();
  expect($(".norea-selectable-work-card > button.norea-source-catalog-card")).toHaveLength(1);
  expect($("button button")).toHaveLength(0);
  expect($(".norea-selectable-work-select-toggle").attr("aria-label")).toBe("library.selection.selectNamed");
});

it("marks the primary button pressable and hides the hover toggle in selection mode", () => {
  const $ = render({ selected: true, selectionMode: true });
  const primary = $(".norea-source-catalog-card");
  expect(primary.attr("aria-pressed")).toBe("true");
  expect(primary.attr("data-selected")).toBe("true");
  expect(primary.attr("aria-label")).toBe("library.selection.selectNamed");
  expect($(".norea-selectable-work-select-toggle")).toHaveLength(0);
});

it("shows a pending status and hides the hover toggle while adding", () => {
  const $ = render({ pending: true });
  expect($(".norea-selectable-work-card").attr("data-pending")).toBe("true");
  expect($("[role=status]").attr("aria-label")).toBe("quickAdd.adding");
  expect($(".norea-selectable-work-select-toggle")).toHaveLength(0);
  expect($(".norea-source-catalog-card").attr("aria-busy")).toBe("true");
});

it("keeps a long-press from selecting the card's title text", () => {
  const css = readFileSync(new URL("../../styles/browse.css", import.meta.url), "utf8");
  const rule = /\.norea-selectable-work-card \{([^}]*)\}/.exec(css)?.[1] ?? "";
  expect(rule).toContain("user-select: none;");
  expect(rule).toContain("-webkit-touch-callout: none;");
});
