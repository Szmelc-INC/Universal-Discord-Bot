// Progressive enhancement only: every page is complete without this file.
for (const fig of document.querySelectorAll('.code[data-copy]')) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'copy';
  button.textContent = 'Copy';
  button.addEventListener('click', async () => {
    let label = 'Copied';
    try { await navigator.clipboard.writeText(fig.querySelector('code').textContent.trim()); } catch { label = 'Copy failed'; }
    button.textContent = label;
    setTimeout(() => { button.textContent = 'Copy'; }, 1500);
  });
  fig.append(button);
}

const filter = document.querySelector('.filter');
if (filter) {
  filter.hidden = false;
  const query = filter.querySelector('input[type=search]');
  const everyone = filter.querySelector('input[type=checkbox]');
  const groups = [...document.querySelectorAll('.cmds tbody')];
  const empty = document.querySelector('.empty');
  const apply = () => {
    const words = query.value.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const group of groups) {
      let visible = 0;
      for (const row of group.querySelectorAll('tr:not(.group)')) {
        const text = row.textContent.toLowerCase();
        row.hidden = !words.every((w) => text.includes(w)) || Boolean(everyone?.checked && row.querySelector('.tag'));
        if (!row.hidden) visible++;
      }
      group.hidden = !visible;
      shown += visible;
    }
    empty.hidden = shown > 0;
  };
  filter.addEventListener('input', apply);
  apply();
}
