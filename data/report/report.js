/* global document */
// The finding filters. Without this script the controls stay hidden and every finding is shown.
(() => {
  const box = document.querySelector(".filters");
  if (box === null) return;
  const selects = [...box.querySelectorAll("select")];
  const rows = [...document.querySelectorAll("tr[data-area]")];
  const groups = document.querySelectorAll(".group");
  const shown = box.querySelector(".shown");

  const apply = () => {
    let visible = 0;
    for (const row of rows) {
      const hide = selects.some(
        (select) => select.value !== "" && row.getAttribute(`data-${select.name}`) !== select.value,
      );
      row.classList.toggle("filtered", hide);
      if (!hide) visible += 1;
    }
    for (const group of groups) {
      group.classList.toggle(
        "filtered",
        group.querySelector("tr[data-area]:not(.filtered)") === null,
      );
    }
    shown.textContent = `Showing ${visible} of ${rows.length} findings`;
  };

  for (const select of selects) select.addEventListener("change", apply);
  box.querySelector("button").addEventListener("click", () => {
    for (const select of selects) select.value = "";
    apply();
  });
  apply();
  box.hidden = false;
})();
