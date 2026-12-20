
(() => {
  const STORAGE_KEY = "dalil_albalad_customer_v1";

  function showToast(msg, ms = 1800) {
    const t = document.getElementById("toast");
    if (!t) return;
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
      .replace(/"/g, "&quot;");
  }

  function escapeJs(str = "") {
    return String(str).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  }

  function loadCustomer() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    } catch {
      return {};
    }
  }

  function saveCustomer(data) {
    try {
      const prev = loadCustomer();
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...prev, ...data }));
    } catch {
      // تجاهل أخطاء التخزين في التصفح الخاص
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
    ver = "69",
    fallbackImg = "kurdi-chicken.jpg"
  }) {
    const grid = document.getElementById(gridId);
    if (!grid) return;

    const fbSrc = `${fallbackImg}?v=${encodeURIComponent(ver)}`;

    grid.innerHTML = products
      .map((p) => {
        const imgSrc = `${p.image}?v=${encodeURIComponent(ver)}`;
        return `
          <article class="item">
            <img
              class="item-img"
              src="${escapeHtml(imgSrc)}"
              alt="${escapeHtml(p.name)}"
              loading="lazy"
              data-fb="0"
              onerror="if(this.dataset.fb!=='1'){this.dataset.fb='1';this.src='${escapeHtml(fbSrc)}';}"
            >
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

    const current = orderBox.value.trim();
    const line = `${name} — الكمية: `;
    if (!current.includes(name)) {
      orderBox.value = current ? `${current}\n${line}` : line;
    }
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
    lineSelectId = "lineSelect",
    nameId = "customerName",
    phoneId = "customerPhone",
    itemsId = "orderItems",
    addressId = "address"
  } = {}) {
    if (event) event.preventDefault();

    const phone = (document.getElementById(lineSelectId)?.value || "963983556590").replace(/\D/g, "");
    const customerName = document.getElementById(nameId)?.value.trim() || "";
    const customerPhone = document.getElementById(phoneId)?.value.trim() || "";
    const orderItems = document.getElementById(itemsId)?.value.trim() || "";
    const address = document.getElementById(addressId)?.value.trim() || "";

    saveCustomer({ name: customerName, phone: customerPhone, address });

    const lines = [
      `طلب جديد — ${storeTitle}`,
      `الاسم: ${customerName}`,
      `الهاتف: ${customerPhone}`,
      `الأصناف:\n${orderItems}`,
      `العنوان / الاستلام: ${address}`
    ];

    const url = `https://wa.me/${phone}?text=${encodeURIComponent(lines.join("\n"))}`;
    window.open(url, "_blank", "noopener,noreferrer");
    showToast("تم تجهيز الطلب لواتساب");
  }

  window.DalilApp = {
    showToast,
    copyPhone,
    renderCatalog,
    addProduct,
    initCustomerFields,
    sendWhatsAppOrder
  };
})();
