function isValidMetric(value) {
  return typeof value === 'number' && value > 0 && Number.isFinite(value);
}

function getWindowMetrics() {
  let menuRect = null;
  let windowInfo = null;

  try {
    if (wx.getMenuButtonBoundingClientRect) {
      menuRect = wx.getMenuButtonBoundingClientRect();
    }
  } catch (err) {}

  try {
    if (wx.getWindowInfo) {
      windowInfo = wx.getWindowInfo();
    }
  } catch (err) {}

  const statusBarHeight = isValidMetric(windowInfo && windowInfo.statusBarHeight)
    ? windowInfo.statusBarHeight
    : 0;
  const menuTop = isValidMetric(menuRect && menuRect.top)
    ? menuRect.top
    : statusBarHeight + 8;
  const menuHeight = isValidMetric(menuRect && menuRect.height)
    ? menuRect.height
    : 32;
  const menuBottom = isValidMetric(menuRect && menuRect.bottom)
    ? menuRect.bottom
    : menuTop + menuHeight;

  return {
    statusBarHeight,
    menuTop,
    menuHeight,
    menuBottom
  };
}

function toPx(value) {
  return `${Math.round(value)}px`;
}

function getNumberOption(options, key, fallback) {
  return typeof options[key] === 'number' && Number.isFinite(options[key])
    ? options[key]
    : fallback;
}

function getNextNavMetrics(options = {}) {
  const metrics = getWindowMetrics();
  const contentGap = getNumberOption(options, 'contentGap', 8);
  const headerExtraHeight = getNumberOption(options, 'headerExtraHeight', 0);
  const fixedTitleHeight = getNumberOption(options, 'fixedTitleHeight', 16);
  const navTop = Math.max(metrics.menuTop, metrics.statusBarHeight + 6);
  const navHeight = metrics.menuHeight;
  const navBottom = Math.max(metrics.menuBottom, navTop + navHeight);
  const contentTopPx = options.simplePageTop
    ? navTop + contentGap
    : navBottom + contentGap;
  const headerHeight = navBottom + headerExtraHeight;
  const fixedTitleTop = navTop + Math.max((navHeight - fixedTitleHeight) / 2, 0);

  return {
    navStyle: `padding-top:${toPx(navTop)};height:${toPx(navHeight)};`,
    navTitleStyle: `top:${toPx(navTop)};height:${toPx(navHeight)};line-height:${toPx(navHeight)};`,
    bodyStyle: `margin-top:${toPx(contentGap)};`,
    headerStyle: `height:${toPx(headerHeight)};padding-top:${toPx(fixedTitleTop)};`,
    contentStyle: `padding-top:${toPx(contentTopPx)};`,
    contentTopPx,
    metrics
  };
}

module.exports = {
  getNextNavMetrics
};
