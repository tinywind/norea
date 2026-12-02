import { ActionIcon, Indicator, Loader, TextInput } from "@mantine/core";
import { useState, type ReactNode } from "react";
import { useTranslation } from "../../i18n";
import { useOverlayBackNavigation } from "../../lib/android-back-navigation";
import { PageHeader } from "../AppFrame";
import { IconButton } from "../IconButton";
import {
  CategoryIcon,
  CloseIcon,
  RefreshIcon,
  SearchIcon,
  ViewOptionsIcon,
} from "../ui/icons";
import { OverflowMenu, type OverflowMenuItem } from "../ui/OverflowMenu";

export interface LibraryAppBarSearch {
  onChange: (search: string) => void;
  value: string;
}

export interface LibraryAppBarRefresh {
  disabled: boolean;
  onRefresh: () => void;
  refreshing: boolean;
}

export interface LibraryAppBarActions {
  activeFilterCount?: number;
  onManageCategories: () => void;
  onOpenViewOptions: () => void;
  viewOptionsOpen?: boolean;
}

interface LibraryAppBarProps {
  actions: LibraryAppBarActions;
  /** Category tabs for the bar's leading slot; null where a side list shows them. */
  categoryTabs?: ReactNode;
  overflowItems: readonly OverflowMenuItem[];
  refresh: LibraryAppBarRefresh;
  search: LibraryAppBarSearch;
  /** Shows the inline search field in place of the search icon. */
  wide: boolean;
}

export function LibraryAppBar({
  actions,
  categoryTabs = null,
  overflowItems,
  refresh,
  search,
  wide,
}: LibraryAppBarProps) {
  const { t } = useTranslation();
  const [searchOpen, setSearchOpen] = useState(search.value !== "");
  const closeSearch = () => {
    search.onChange("");
    setSearchOpen(false);
  };

  useOverlayBackNavigation(!wide && searchOpen, closeSearch);

  if (!wide && searchOpen) {
    return (
      <PageHeader
        backLabel={t("library.search.close")}
        onBack={closeSearch}
        title={t("nav.library")}
      >
        <LibrarySearchField autoFocus onChange={search.onChange} value={search.value} />
      </PageHeader>
    );
  }

  const searchField = wide ? (
    <LibrarySearchField onChange={search.onChange} value={search.value} />
  ) : null;

  const manageCategories = (
    <IconButton label={t("library.manageCategories")} onClick={actions.onManageCategories} size="lg">
      <CategoryIcon />
    </IconButton>
  );

  const activeFilterCount = actions.activeFilterCount ?? 0;
  const menuItems: OverflowMenuItem[] = wide
    ? [...overflowItems]
    : [
        {
          disabled: refresh.disabled || refresh.refreshing,
          icon: RefreshIcon,
          label: t("library.refresh"),
          onClick: refresh.onRefresh,
        },
        {
          icon: CategoryIcon,
          label: t("library.manageCategories"),
          onClick: actions.onManageCategories,
        },
        ...overflowItems,
      ];

  return (
    <PageHeader
      actions={
        <>
          {wide ? (categoryTabs ? searchField : null) : (
            <IconButton
              label={t("library.search.aria")}
              onClick={() => setSearchOpen(true)}
              size="lg"
            >
              <SearchIcon />
            </IconButton>
          )}
          {wide ? (
            <IconButton
              disabled={refresh.disabled || refresh.refreshing}
              label={t("library.refresh")}
              onClick={refresh.onRefresh}
              size="lg"
            >
              {refresh.refreshing ? <Loader size="sm" /> : <RefreshIcon />}
            </IconButton>
          ) : null}
          <Indicator
            disabled={activeFilterCount === 0}
            label={activeFilterCount}
            offset={6}
            size={16}
          >
            <IconButton
              aria-expanded={actions.viewOptionsOpen}
              aria-haspopup="dialog"
              label={
                activeFilterCount > 0
                  ? t("library.viewOptions.active", { count: activeFilterCount })
                  : t("library.viewOptions.title")
              }
              onClick={actions.onOpenViewOptions}
              size="lg"
            >
              <ViewOptionsIcon />
            </IconButton>
          </Indicator>
          <OverflowMenu items={menuItems} label={t("common.more")} />
        </>
      }
      className="norea-library-app-bar"
      title={t("nav.library")}
      titleHidden
    >
      {wide && !categoryTabs ? (
        <div className="norea-library-category-heading"><span aria-hidden="true">{t("nav.library")}</span>{manageCategories}</div>
      ) : null}
      {categoryTabs ?? searchField}
      {wide && categoryTabs ? manageCategories : null}
    </PageHeader>
  );
}

function LibrarySearchField({
  autoFocus,
  onChange,
  value,
}: {
  autoFocus?: boolean;
  onChange: (value: string) => void;
  value: string;
}) {
  const { t } = useTranslation();

  return (
    <TextInput
      aria-label={t("library.search.aria")}
      autoFocus={autoFocus}
      className="norea-library-search"
      leftSection={<SearchIcon size="1.125rem" />}
      onChange={(event) => onChange(event.currentTarget.value)}
      placeholder={t("library.search.placeholder")}
      rightSection={
        value ? (
          <ActionIcon
            aria-label={t("searchBar.clear")}
            onClick={() => onChange("")}
            variant="subtle"
          >
            <CloseIcon size="1.125rem" />
          </ActionIcon>
        ) : null
      }
      value={value}
    />
  );
}
