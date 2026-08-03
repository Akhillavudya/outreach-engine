import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { glob } from "./helpers/glob";

/**
 * `DropdownMenuLabel` renders Base UI's `Menu.GroupLabel`, which reads a
 * context that only `Menu.Group` provides and **throws** when there is none —
 * Base UI error #31. Because the menu content renders inside the page's React
 * tree, that throw is not contained to the menu: it takes the whole route down
 * to "This page couldn't load".
 *
 * Every label in the app was outside a group, so opening the bulk Tag, Stage or
 * Enrol menus, the "More" filter menu, or the drawer's Tags menu crashed the
 * lead console. Nothing caught it: the component typechecks, the build
 * succeeds, and the crash only happens when a human opens the menu.
 *
 * This is a source check rather than a render test because the suite has no DOM
 * environment, and adding one to catch a structural rule is more machinery than
 * the rule needs. It reads what it can actually prove: that no
 * `DropdownMenuLabel` appears in a file without a `DropdownMenuGroup` around
 * it. Use `DropdownMenuNote` for menu text that labels no group.
 */
describe("dropdown menu structure", () => {
  const files = glob("src", /\.tsx$/).filter(
    (path) => !path.includes("components/ui/dropdown-menu"),
  );

  it("finds the files it is supposed to be checking", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  for (const path of files) {
    const source = readFileSync(path, "utf8");
    if (!source.includes("<DropdownMenuLabel")) continue;

    it(`${path} wraps every DropdownMenuLabel in a DropdownMenuGroup`, () => {
      const labels = source.match(/<DropdownMenuLabel/g)?.length ?? 0;
      const groups = source.match(/<DropdownMenuGroup/g)?.length ?? 0;
      expect(groups).toBeGreaterThanOrEqual(labels);
    });
  }
});
