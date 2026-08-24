// Workday-specific form-filling quirks. Workday's own ATS pages
// (workday.com / myworkdayjobs.com) render form controls very differently from
// Greenhouse/Ashby/Lever — this module holds behavior that's specific to that
// platform so it doesn't get tangled into the generic fill logic in content.ts.

export function isWorkdayPage(): boolean {
  return /workday\.com|myworkdayjobs\.com/.test(window.location.hostname);
}

function getVisibleRoleOptions(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"], [role="menuitem"]'))
    .filter(opt => {
      if (opt.getAttribute('aria-hidden') === 'true') return false;
      const rect = opt.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
}

function matchesKeyword(optionText: string, keyword: string): boolean {
  const text = optionText.toLowerCase().trim();
  const k = keyword.toLowerCase().trim();
  if (!k || !text) return false;
  return text === k || text.startsWith(k) || text.includes(k);
}

// Workday renders some dropdowns (e.g. "How Did You Hear About Us?") as a
// two-level picker: a flat list of categories ("Social Media/Job Board",
// "Employee Referral", ...), each of which drills into a sublist of specific
// options ("LinkedIn", "Twitter/X", ...) rather than exposing every option at
// once. The generic single-level activateCustomSelect can't reach the second
// level, so this opens the menu, clicks into the matching category, waits for
// the sublist to render, then matches the real target inside it.
export async function activateNestedWorkdaySelect(
  typingInput: HTMLInputElement,
  container: Element,
  keywords: string[],
  categoryKeywords: string[]
): Promise<boolean> {
  typingInput.focus();
  typingInput.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'ArrowDown', keyCode: 40, which: 40, bubbles: true, cancelable: true,
  }));

  await new Promise(r => setTimeout(r, 500));
  let options = getVisibleRoleOptions();

  if (!options.length) {
    container.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
    container.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, view: window }));
    await new Promise(r => setTimeout(r, 500));
    options = getVisibleRoleOptions();
  }

  if (!options.length) return false;

  let category: HTMLElement | undefined;
  for (const kw of categoryKeywords) {
    category = options.find(opt => matchesKeyword(opt.textContent || '', kw));
    if (category) break;
  }

  if (!category) {
    typingInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    typingInput.blur();
    return false;
  }

  category.click();
  await new Promise(r => setTimeout(r, 500));
  const subOptions = getVisibleRoleOptions();

  let target: HTMLElement | undefined;
  for (const kw of keywords) {
    target = subOptions.find(opt => matchesKeyword(opt.textContent || '', kw));
    if (target) break;
  }

  if (target) {
    target.click();
    return true;
  }

  typingInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  typingInput.blur();
  return false;
}
