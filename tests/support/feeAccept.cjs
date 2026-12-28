/** Quote a barn card payment and attach the acceptance fields the pay routes now require. */
async function withFeeAcceptance(call, quotePath, body) {
  const quote = await call(quotePath, {
    method: "POST",
    body: {
      paymentMethod: body.token || body.paymentMethod,
      token: body.token,
      methodId: body.methodId,
      type: body.type || "card",
      channel: body.channel,
    },
  });
  if (quote.status === 200 && quote.data && Number(quote.data.cardFeeCents) > 0) {
    return {
      ...body,
      acceptedTotalCents: quote.data.totalCents,
      acceptedSurchargeCents: quote.data.cardFeeCents,
      feeTermsVersion: quote.data.feeTermsVersion || "card-surcharge",
    };
  }
  return body;
}

module.exports = { withFeeAcceptance };
