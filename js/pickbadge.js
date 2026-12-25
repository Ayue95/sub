// 选完文件后的紧凑小标签：只在有选择时出现，显示数量（或清单名），点 × 清空。
// 不再单独占一行灰字；文件名、文件夹名、总时长等细节放进悬停提示。
export function setPickBadge(host, text, title, onClear) {
  if (!host) return;
  host.innerHTML = "";
  if (!text) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  host.className = "pick-badge";
  host.title = title || text;

  const label = document.createElement("span");
  label.className = "pick-badge-text";
  label.textContent = text;

  const x = document.createElement("button");
  x.type = "button";
  x.className = "pick-badge-x";
  x.setAttribute("aria-label", "清空已选");
  x.title = "清空";
  x.textContent = "×";
  x.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (onClear) onClear();
  });

  host.append(label, x);
}
