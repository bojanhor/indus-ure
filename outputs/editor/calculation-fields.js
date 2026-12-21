// Only decimal literals, parentheses and the four basic operations. Keep
// fractions exact until the result is rounded to the field's precision.
function calculateDecimal(expression, places = 2, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const invalid = () => { throw new Error("Preveri račun. Primer: (18 + 44) / 2."); };
  if (expression.length > 128) invalid();
  const text = expression.trim().replace(/^=/, "").replace(/,/g, ".")
    .replace(/[×xX]/g, "*").replace(/÷/g, "/").replace(/−/g, "-");
  let pos = 0;
  function take(symbol) {
    while (/\s/.test(text.charAt(pos))) pos++;
    if (text[pos] !== symbol) return false;
    pos++;
    return true;
  }
  function factor() {
    const sign = take("-") ? -1n : 1n;
    if (take("(")) {
      const [n, d] = sum();
      if (!take(")")) invalid();
      return [sign * n, d];
    }
    const number = /^(?:\d+(?:\.\d*)?|\.\d+)/.exec(text.slice(pos))?.[0];
    if (!number) invalid();
    pos += number.length;
    const [whole, fraction = ""] = number.split(".");
    return [sign * BigInt(whole + fraction), 10n ** BigInt(fraction.length)];
  }
  function product() {
    let [n, d] = factor();
    while (take("*") || take("/")) {
      const divide = text[pos - 1] === "/";
      const [a, b] = factor();
      if (divide && a === 0n) throw new Error("Deljenje z nič ni mogoče.");
      n *= divide ? b : a;
      d *= divide ? a : b;
    }
    return d < 0n ? [-n, -d] : [n, d];
  }
  function sum() {
    let [n, d] = product();
    while (take("+") || take("-")) {
      const subtract = text[pos - 1] === "-";
      const [a, b] = product();
      n = n * b + (subtract ? -a : a) * d;
      d *= b;
    }
    return [n, d];
  }
  const [n, d] = sum();
  if (pos !== text.length) invalid();
  const scale = 10n ** BigInt(places);
  const scaled = n * scale;
  if (scaled < BigInt(Math.round(min * Number(scale))) * d || scaled > BigInt(Math.round(max * Number(scale))) * d) {
    throw new Error("Rezultat je zunaj dovoljenega obsega.");
  }
  if (!places && n % d !== 0n) throw new Error("Rezultat mora biti celo število.");
  const rounded = (scaled + d / 2n) / d;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) invalid();
  return Number(rounded) / Number(scale);
}

function createCalculationFields({ showNotice, showFormValidationError }) {
  const selector = "input[data-calc]";
  function read(input) {
    if (!input.value.trim()) return undefined;
    const result = calculateDecimal(input.value, Number(input.dataset.calc), Number(input.min || 0),
      input.max ? Number(input.max) : undefined);
    // Never silently round a manually typed amount. Only arithmetic rounds.
    const raw = input.value.trim().replace(",", ".");
    if (/^[\d.]+$/.test(raw) && Number(raw) !== result) {
      throw new Error("Preveč decimalnih mest. Preveri vpisano vrednost.");
    }
    return result;
  }
  function commit(input) {
    const value = read(input);
    if (value !== undefined) input.value = String(value);
  }
  function validate(root) {
    for (const input of root.querySelectorAll(selector)) {
      // Saving a task temporarily disables even the editable controls.
      if (input.readOnly || (input.disabled && !input.dataset.todoDialogWasEnabled) || input.closest(".hidden")) continue;
      // Reusing a form must not change previously stored numeric values
      // (including legacy rates with more decimal places).
      if (/^\d+(?:\.\d+)?$/.test(input.value) && !input.hasAttribute("aria-invalid") && input !== document.activeElement
          && Number(input.value) >= Number(input.min || 0) && (!input.max || Number(input.value) <= Number(input.max))) continue;
      try { commit(input); }
      catch (error) {
        showFormValidationError(input, error.message, input);
        return false;
      }
    }
    return true;
  }
  function install() {
    // Run before existing change listeners (inline save, quarter-hour rounding).
    document.addEventListener("change", event => {
      const input = event.target;
      if (!input.matches?.(selector) || input.disabled || input.readOnly) return;
      const original = input.value;
      try { commit(input); }
      catch (error) {
        event.stopImmediatePropagation();
        input.setAttribute("aria-invalid", "true");
        showNotice(error.message);
        return;
      }
      if (input.value !== original) input.dispatchEvent(new Event("input", { bubbles: true }));
    }, true);
    document.addEventListener("input", event => {
      if (event.target.matches?.(selector)) event.target.removeAttribute("aria-invalid");
    }, true);
    document.addEventListener("close", event => {
      if (!event.target.matches?.("dialog")) return;
      for (const input of event.target.querySelectorAll('input[data-calc][aria-invalid]')) input.removeAttribute("aria-invalid");
    }, true);
    document.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing || event.ctrlKey || event.metaKey) return;
      const input = event.target;
      if (!input.matches?.(selector) || input.readOnly || !/[^\d.,\s]/.test(input.value)) return;
      // Enter evaluates the expression without also confirming a payment.
      event.preventDefault();
      event.stopImmediatePropagation();
      input.blur();
    }, true);
  }
  return { install, read, validate };
}
