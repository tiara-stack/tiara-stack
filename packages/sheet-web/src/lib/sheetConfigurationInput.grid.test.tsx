// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { requestGridChange } from "./sheetConfigurationInput";

afterEach(cleanup);

function Editor({ section }: { section: "teams" | "schedules" }) {
  const [a, b] = [{ entryId: "A" }, { entryId: "B" }] as const;
  const [editing, setEditing] = useState({ teams: [a, b], schedules: [a, b] });
  const [path, setPath] = useState(
    section === "teams" ? "teams[0].userNames" : "schedules[0].hourRange",
  );
  const [pending, setPending] = useState({ dirty: false, invalid: false });
  const [confirm, setConfirm] = useState<() => void>();
  const [changed, setChanged] = useState(false);
  const blocked = pending.dirty || pending.invalid;
  const change = (remove: boolean) =>
    requestGridChange({
      section,
      selectedPath: path,
      editing,
      next: { ...editing, [section]: remove ? [b] : [b, a] },
      hasPendingEditorState: blocked,
      confirmDiscard: (action) => setConfirm(() => action),
      clearPendingEditorState: () => setPending({ dirty: false, invalid: false }),
      updateStudioLocation: (target, field) => setPath(field ?? target),
      apply: (next) => {
        setEditing(next);
        setChanged(true);
      },
    });
  return (
    <>
      <output>
        {editing[section].map((entry) => entry.entryId).join("")} {path}
      </output>
      {path !== "overview" && (
        <input
          key={path}
          onChange={(event) => setPending({ dirty: true, invalid: event.target.value === "!" })}
        />
      )}
      <button onClick={() => change(false)}>Move</button>
      <button onClick={() => change(true)}>Remove</button>
      <button onClick={() => setPending({ dirty: false, invalid: false })}>Finish edit</button>
      {confirm && (
        <>
          <button onClick={() => setConfirm(undefined)}>Cancel</button>
          <button
            onClick={() => {
              confirm();
              setConfirm(undefined);
            }}
          >
            Discard
          </button>
        </>
      )}
      {changed && !blocked && <button>Save</button>}
    </>
  );
}

for (const section of ["teams", "schedules"] as const) {
  for (const action of ["Move", "Remove"]) {
    it.each(["A1:B2", "!"])(`protects pending %s on ${section} ${action}`, (value) => {
      const view = render(<Editor section={section} />);
      const input = view.getByRole("textbox");
      fireEvent.change(input, { target: { value } });
      fireEvent.click(view.getByText(action));
      fireEvent.click(view.getByText("Cancel"));
      expect(view.getByDisplayValue(value)).toBe(input);
      expect(view.getByText(/^AB /).textContent).toContain(section + "[0]");
      expect(view.queryByText("Save")).toBeNull();
      fireEvent.click(view.getByText(action));
      fireEvent.click(view.getByText("Discard"));
      expect(view.getByText("Save")).toBeDefined();
      expect(view.getByRole("status").textContent).toContain(
        action === "Move" ? "BA " + section + "[1]" : "B overview",
      );
    });
  }
  it(`moves ${section} without a prompt once the edit is finished`, () => {
    const view = render(<Editor section={section} />);
    fireEvent.change(view.getByRole("textbox"), { target: { value: "A1:B2" } });
    fireEvent.click(view.getByText("Finish edit"));
    fireEvent.click(view.getByText("Move"));
    expect(view.queryByText("Discard")).toBeNull();
    expect(view.getByText("Save")).toBeDefined();
    expect(view.getByRole("status").textContent).toContain("BA " + section + "[1]");
  });
}
