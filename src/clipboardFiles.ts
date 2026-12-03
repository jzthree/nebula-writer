/**
 * Files pasted into a message box, to attach the way a dropped file is: a
 * screenshot, or a picture copied from a page, arrives as a file with no text
 * beside it. When the clipboard carries text as well, the text is what was
 * meant (Word and Excel put a picture of what was copied next to its text),
 * so nothing is taken and the paste stays an ordinary text paste.
 *
 * The browser names every pasted picture "image.png" and attachments are kept
 * by name, so a pasted picture is named for when it was pasted instead.
 */
export function pastedFiles(data: Pick<DataTransfer, "getData" | "items" | "files"> | null, now: Date = new Date()): File[] {
  if (!data || data.getData("text/plain").trim()) {
    return [];
  }
  const fromItems = Array.from(data.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file));
  const files = fromItems.length ? fromItems : Array.from(data.files ?? []);
  const pictures = files.filter((file) => file.type.startsWith("image/")).length;
  let picture = 0;
  return files.map((file) => {
    if (!file.type.startsWith("image/")) {
      return file;
    }
    picture += 1;
    const name = `pasted-image-${stamp(now)}${pictures > 1 ? `-${picture}` : ""}.${extensionFor(file.type)}`;
    return new File([file], name, { type: file.type, lastModified: file.lastModified });
  });
}

function stamp(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function extensionFor(type: string): string {
  const subtype = type.slice("image/".length).replace(/\+.*$/, "").toLowerCase();
  return subtype === "jpeg" ? "jpg" : subtype || "png";
}
