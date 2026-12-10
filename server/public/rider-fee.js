// Logic for public/rider-fee.html (kept out of the page for the strict Content-Security-Policy
// set in app.js). The rider app opens this page in the phone's browser with the Razorpay order in
// the query string (POST /api/partner/security-fee/checkout builds the URL). After paying, the page
// confirms the payment itself (POST /api/rider-fee/verify) and tells the rider to go back to the
// app, which re-reads the fee when it returns to the foreground.
var params = new URLSearchParams(window.location.search);
var key = params.get('key');
var orderId = params.get('order_id');
var amount = Number(params.get('amount'));
var currency = params.get('currency') || 'INR';
var name = params.get('name') || 'Yulo';

var box = document.getElementById('box');
var titleEl = document.getElementById('title');
var statusEl = document.getElementById('status');
var retryEl = document.getElementById('retry');

function show(kind, title, text, canRetry) {
  box.className = kind;
  titleEl.textContent = title;
  statusEl.textContent = text;
  retryEl.style.display = canRetry ? 'inline-block' : 'none';
}

function confirmPayment(response) {
  show('', 'Confirming payment…', 'Please keep this page open.', false);
  fetch('/api/rider-fee/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      razorpay_order_id: response.razorpay_order_id,
      razorpay_payment_id: response.razorpay_payment_id,
      razorpay_signature: response.razorpay_signature,
    }),
  })
    .then(function (res) {
      if (res.ok || res.status === 409) {
        show('ok', 'Payment received', 'Go back to the Yulo app. You can go online now.', false);
      } else {
        show('bad', 'We couldn’t confirm it here', 'If money left your account, go back to the Yulo app: it will update within a few minutes.', false);
      }
    })
    .catch(function () {
      show('bad', 'We couldn’t confirm it here', 'If money left your account, go back to the Yulo app: it will update within a few minutes.', false);
    });
}

function open() {
  var rzp = new Razorpay({
    key: key,
    order_id: orderId,
    amount: amount,
    currency: currency,
    name: name,
    description: 'Food safety fee',
    handler: confirmPayment,
    modal: {
      ondismiss: function () {
        show('', 'Payment not finished', 'You can pay now, or go back to the Yulo app and try later.', true);
      },
    },
  });
  rzp.on('payment.failed', function () {
    show('bad', 'Payment failed', 'No money was taken. You can try again.', true);
  });
  show('', 'Food safety fee', 'Opening payment…', false);
  rzp.open();
}

retryEl.addEventListener('click', open);

if (!key || !orderId || !Number.isFinite(amount) || amount <= 0) {
  show('bad', 'Link not valid', 'Go back to the Yulo app and tap Pay again.', false);
} else {
  open();
}
