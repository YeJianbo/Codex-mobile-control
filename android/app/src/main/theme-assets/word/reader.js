(async () => {
  try {
    const source = await fetch("original.docx", {cache:"no-store"});
    if (!source.ok) throw Error("DOCX unavailable");
    const paper = document.getElementById("paper");
    await document.fonts.load("16px STIX");
    const result = await WordRenderer.render(await source.arrayBuffer(), paper);
    const sheets = paper.querySelectorAll("section.docx");
    if (!sheets.length) throw Error("Empty document");
    const width = Array.from(sheets).reduce((max, sheet) => Math.max(max, sheet.offsetWidth), 0) + 24;
    document.querySelector("meta[name=viewport]").content = "width=" + width + ",maximum-scale=5,user-scalable=yes";
    window.addEventListener("pagehide", () => result.dispose(), {once:true});
    document.title = "Ready";
  } catch (error) {
    console.error(error);
    document.title = "Failed";
  }
})();
