// @vitest-environment node
import { describe, expect, it } from "vitest";
import { pastedFiles } from "../src/clipboardFiles";

/** A clipboard as the paste event shows it: its text, and its files as items. */
function clipboard(text: string, files: File[]) {
  return {
    getData: (type: string) => (type === "text/plain" ? text : ""),
    items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })) as unknown as DataTransferItemList,
    files: files as unknown as FileList
  };
}

const AT = new Date(2026, 11, 3, 14, 5, 9);

describe("pasting into a message box", () => {
  it("takes a pasted picture, named for when it was pasted", () => {
    const [file] = pastedFiles(clipboard("", [new File(["png"], "image.png", { type: "image/png" })]), AT);
    expect(file.name).toBe("pasted-image-20261203-140509.png");
    expect(file.type).toBe("image/png");
    const two = pastedFiles(clipboard("", [new File(["a"], "image.png", { type: "image/png" }), new File(["b"], "image.jpeg", { type: "image/jpeg" })]), AT);
    expect(two.map((item) => item.name)).toEqual(["pasted-image-20261203-140509-1.png", "pasted-image-20261203-140509-2.jpg"]);
  });

  it("keeps other files' names, and leaves a text paste alone even with a picture beside it", () => {
    expect(pastedFiles(clipboard("", [new File(["%PDF"], "packet.pdf", { type: "application/pdf" })]), AT)[0].name).toBe("packet.pdf");
    // Word and Excel put a picture of the copied text on the clipboard too: the text is what was meant.
    expect(pastedFiles(clipboard("Aim 1. Map accessibility.", [new File(["png"], "image.png", { type: "image/png" })]), AT)).toEqual([]);
    expect(pastedFiles(clipboard("just text", []), AT)).toEqual([]);
    expect(pastedFiles(null, AT)).toEqual([]);
  });
});
