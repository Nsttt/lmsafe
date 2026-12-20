const labels = new Map([
  ["language-sh", "Shell"],
  ["language-env", ".env"],
  ["language-yaml", "YAML"],
]);

for (const code of document.querySelectorAll<HTMLElement>("pre > code")) {
  const label = labels.get(code.className);
  const pre = code.parentElement;
  if (!label || !pre) continue;
  const source = code.textContent.trimEnd();

  // Wrap paths between segments and distinguish continuation lines on phones.
  if (code.classList.contains("language-sh")) {
    code.replaceChildren();
    for (const command of source.split("\n")) {
      const line = document.createElement("span");
      line.className = "ln";
      for (const part of command.split(/(?<=:\/\/)|(?<=[^:/]\/)/)) {
        if (line.hasChildNodes()) line.append(document.createElement("wbr"));
        line.append(part);
      }
      code.append(line);
    }
  }

  if (!navigator.clipboard) continue;
  let header = pre.closest(".slip")?.querySelector(".slip__head");
  if (!header) {
    header = document.createElement("div");
    header.className = "code-head";
    header.textContent = label;
    pre.before(header);
  }
  const button = document.createElement("button");
  button.type = "button";
  button.className = "copy";
  button.textContent = "Copy";
  button.setAttribute("aria-live", "polite");
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(source);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select and copy manually";
    }
    setTimeout(() => {
      button.textContent = "Copy";
    }, 2500);
  });
  header.append(button);
}
