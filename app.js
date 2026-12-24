(() => {
  const APP_VERSION = "127";
  const CUSTOMER_KEY = "dalil_albalad_customer_v1";
  const BASKET_PREFIX = "dalil_albalad_basket_";

  function ensureToast() {
    let t = document.getElementById("toast");
    if (!t) {
      t = document.createElement("div");
      t.id = "toast";
      t.className = "toast";
      t.setAttribute("role", "status");
      t.setAttribute("aria-live", "polite");
      document.body.appendChild(t);
    }
    return t;
  }

  function showToast(msg, ms = 1800) {
    const t = ensureToast();
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => t.classList.remove("show"), ms);
  }

  function escapeHtml(str = "") {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escapeJs(str = "") {
    return String(str).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  }

  function normalizePhone(phone = "") {
    return String(phone).replace(/\D+/g, "");
  }

  function withVersion(url = "", ver = APP_VERSION) {
    if (!url) return "";
    return url.includes("v=") ? url : `${url}${url.includes("?") ? "&" : "?"}v=${encodeURIComponent(ver)}`;
  }

  function loadCustomer() {
    try {
      return JSON.parse(localStorage.getItem(CUSTOMER_KEY) || "{}");
    } catch {
      return {};
    }
  }

  function saveCustomer(data) {
    try {
      const prev = loadCustomer();
      localStorage.setItem(CUSTOMER_KEY, JSON.stringify({ ...prev, ...data }));
    } catch {
      // تجاهل أخطاء التخزين في التصفح الخاص
    }
  }

  function loadBasket(storeKey = "default") {
    try {
      const raw = JSON.parse(localStorage.getItem(`${BASKET_PREFIX}${storeKey}`) || "{}");
      return raw && typeof raw === "object" ? raw : {};
    } catch {
      return {};
    }
  }

  function saveBasket(storeKey = "default", basket = {}) {
    try {
      localStorage.setItem(`${BASKET_PREFIX}${storeKey}`, JSON.stringify(basket));
    } catch {
      // تجاهل أخطاء التخزين
    }
  }

  function clearBasket(storeKey = "default") {
    try {
      localStorage.removeItem(`${BASKET_PREFIX}${storeKey}`);
    } catch {
      // تجاهل أخطاء التخزين
    }
  }

  function copyPhone(phone) {
    if (!phone) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(phone).then(
        () => showToast(`تم نسخ الرقم: ${phone}`),
        () => fallbackCopy(phone)
      );
    } else {
      fallbackCopy(phone);
    }
  }

  function fallbackCopy(phone) {
    const tmp = document.createElement("textarea");
    tmp.value = phone;
    tmp.style.position = "fixed";
    tmp.style.opacity = "0";
    document.body.appendChild(tmp);
    tmp.select();
    try {
      document.execCommand("copy");
      showToast(`تم نسخ الرقم: ${phone}`);
    } catch {
      showToast(phone);
    }
    document.body.removeChild(tmp);
  }

  function renderCatalog({
    gridId = "itemsGrid",
    orderBoxId = "orderItems",
    products = [],
    ver = APP_VERSION,
    fallbackImg = ""
  }) {
    const grid = document.getElementById(gridId);
    if (!grid) return;

    const fbSrc = fallbackImg ? withVersion(fallbackImg, ver) : "";
    const onErrAttr = fbSrc
      ? `data-fb="0" onerror="if(this.dataset.fb!=='1'){this.dataset.fb='1';this.src='${escapeHtml(fbSrc)}';}else{this.remove();}"`
      : `onerror="this.remove();"`;

    grid.innerHTML = products
      .map((p, idx) => {
        const imgSrc = p.image ? withVersion(p.image, ver) : "";
        const loadingAttr = idx < 2 ? "eager" : "lazy";
        const imgHtml = imgSrc
          ? `<img class="item-img" src="${escapeHtml(imgSrc)}" alt="${escapeHtml(p.name)}" loading="${loadingAttr}" ${onErrAttr}>`
          : "";

        return `
          <article class="item">
            ${imgHtml}
            <div class="item-body">
              <div class="item-top">
                <strong>${escapeHtml(p.name)}</strong>
                <span class="tag">${escapeHtml(p.unit || "حسب الطلب")}</span>
              </div>
              <p>${escapeHtml(p.desc || "")}</p>
              <button
                type="button"
                class="btn btn-brand"
                onclick="DalilApp.addProduct('${escapeJs(p.name)}', '${escapeJs(orderBoxId)}')"
              >
                إضافة للطلب
              </button>
            </div>
          </article>
        `;
      })
      .join("");
  }

  function addProduct(name, orderBoxId = "orderItems") {
    const orderBox = document.getElementById(orderBoxId);
    if (!orderBox) return;

    const line = `${name} — الكمية: 1`;
    const current = orderBox.value.trim();
    orderBox.value = current ? `${current}\n${line}` : line;
    showToast(`تمت إضافة ${name}`);
    orderBox.focus();
  }

  function initCustomerFields({
    nameId = "customerName",
    phoneId = "customerPhone",
    addressId = "address"
  } = {}) {
    const saved = loadCustomer();
    const nameEl = document.getElementById(nameId);
    const phoneEl = document.getElementById(phoneId);
    const addrEl = document.getElementById(addressId);

    if (nameEl && saved.name && !nameEl.value) nameEl.value = saved.name;
    if (phoneEl && saved.phone && !phoneEl.value) phoneEl.value = saved.phone;
    if (addrEl && saved.address && !addrEl.value) addrEl.value = saved.address;
  }

  function sendWhatsAppOrder(event, {
    storeTitle = "دليل البلد — إنخل",
    defaultPhone = "963994693968",
    lineSelectId = "lineSelect",
    nameId = "customerName",
    phoneId = "customerPhone",
    itemsId = "orderItems",
    addressId = "address"
  } = {}) {
    if (event) event.preventDefault();

    const selectedPhone = document.getElementById(lineSelectId)?.value || defaultPhone;
    const phone = normalizePhone(selectedPhone) || normalizePhone(defaultPhone);
    const customerName = document.getElementById(nameId)?.value.trim() || "";
    const customerPhone = document.getElementById(phoneId)?.value.trim() || "";
    const orderItems = document.getElementById(itemsId)?.value.trim() || "";
    const address = document.getElementById(addressId)?.value.trim() || "";

    if (!orderItems) {
      showToast("أضف صنفاً واحداً على الأقل قبل الإرسال");
      return;
    }

    saveCustomer({ name: customerName, phone: customerPhone, address });

    const lines = [
      `طلب جديد — ${storeTitle}`,
      customerName ? `الاسم: ${customerName}` : "",
      customerPhone ? `الهاتف: ${customerPhone}` : "",
      `الأصناف:\n${orderItems}`,
      address ? `العنوان / الاستلام: ${address}` : ""
    ].filter(Boolean);

    const url = `https://wa.me/${phone}?text=${encodeURIComponent(lines.join("\n"))}`;
    window.open(url, "_blank", "noopener,noreferrer");
    showToast("تم تجهيز الطلب لواتساب");
  }

  async function loadProvidersBySection(sectionId, ver = APP_VERSION) {
    try {
      const res = await fetch(withVersion("data.json", ver), { cache: "no-store" });
      if (!res.ok) return [];
      const data = await res.json();
      if (!Array.isArray(data.providers)) return [];
      return data.providers.filter((p) => p.sectionId === sectionId);
    } catch {
      return [];
    }
  }

  window.DalilApp = {
    version: APP_VERSION,
    withVersion,
    showToast,
    copyPhone,
    normalizePhone,
    loadCustomer,
    saveCustomer,
    loadBasket,
    saveBasket,
    clearBasket,
    renderCatalog,
    addProduct,
    initCustomerFields,
    sendWhatsAppOrder,
    loadProvidersBySection
  };
})();
