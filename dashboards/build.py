"""Turn a DashboardConfig into the JSON payload the template/browser consume."""

from __future__ import annotations

import calendar
from datetime import date, datetime, timezone

import pandas as pd

from .config_schema import DashboardConfig, SeriesConfig
from .data_sources import read_group_daily
from .odoo_client import OdooClient, get_client
from .special_sources import COMPOSITE_SOURCES


def _month_bounds(today: date) -> tuple[date, date]:
    month_start = today.replace(day=1)
    last_day = calendar.monthrange(today.year, today.month)[1]
    month_end = today.replace(day=last_day)
    return month_start, month_end


def _axis_days(target_dates: list[str], month_start: date, month_end: date) -> list[date]:
    """The chart's days: the month's dates in x_daily_sales_targets, exactly as
    Odoo has them ("always trust Odoo") — no weekends, bank holidays or Christmas
    shutdown. A month with no target rows falls back to Monday–Friday. Mirrors
    lib/dataSources.js's axisDays."""
    if not target_dates:
        return [ts.date() for ts in pd.bdate_range(month_start, month_end)]
    return sorted({date.fromisoformat(str(d)[:10]) for d in target_dates})


def _target_days(client: OdooClient, month_start: date, month_end: date) -> list[str]:
    rows = client.search_read(
        "x_daily_sales_targets",
        [["x_studio_date", ">=", month_start.isoformat()], ["x_studio_date", "<=", month_end.isoformat()]],
        fields=["x_studio_date"], limit=100, order="x_studio_date asc",
    )
    return [r["x_studio_date"] for r in rows if r.get("x_studio_date")]


def _fold_onto_axis(daily: pd.Series, axis: list[date]) -> pd.Series:
    """Activity on a day that isn't on the chart folds BACKWARD onto the previous
    chart day, or FORWARD onto the first one when there is no earlier chart day
    in the month (money dated the 1st of a month opening on a weekend or holiday
    must not escape into the previous month — the Aug 2026 data-loss bug).
    Nothing is dropped. Mirrors lib/dataSources.js's foldOntoAxis."""
    if daily.empty:
        return daily
    out: dict = {}
    for ts, val in daily.items():
        d = pd.Timestamp(ts).date()
        key = axis[0]
        for a in axis:
            if a <= d:
                key = a
            else:
                break
        k = pd.Timestamp(key)
        out[k] = out.get(k, 0.0) + val
    return pd.Series(out).sort_index()


def _daily_for_series(
    client: OdooClient, s: SeriesConfig, month_start: date, month_end: date, today: date, day_to: date,
    axis: list[date],
) -> pd.Series:
    if s.source == "read_group":
        if not (s.model and s.date_field and s.measure):
            raise ValueError(f"series '{s.key}': read_group source needs model/date_field/measure")
        daily = read_group_daily(client, s.model, s.domain, s.date_field, s.measure, month_start, day_to)
    elif s.source in COMPOSITE_SOURCES:
        daily = COMPOSITE_SOURCES[s.source](client, month_start, month_end, today)
        daily = daily[daily.index <= pd.Timestamp(day_to)]
    else:
        raise ValueError(f"series '{s.key}': unknown source '{s.source}'")
    # Weekends, bank holidays and the shutdown aren't chart days; fold onto one.
    return _fold_onto_axis(daily, axis)


def build_dashboard(cfg: DashboardConfig, today: date | None = None) -> dict:
    client = get_client()
    today = today or date.today()
    month_start, month_end = _month_bounds(today)
    # The days are the targets table's days ("always trust Odoo").
    x_axis = _axis_days(_target_days(client, month_start, month_end), month_start, month_end)
    last_day = x_axis[-1]

    series_out = []
    latest = {}
    for s in cfg.series:
        day_to = last_day if s.extend_to_month_end else min(today, month_end)
        daily = _daily_for_series(client, s, month_start, month_end, today, day_to, x_axis)

        if s.cumulative:
            full_range = pd.DatetimeIndex([pd.Timestamp(d) for d in x_axis if d <= day_to])
            series_values = daily.reindex(full_range, fill_value=0.0).cumsum()
        else:
            series_values = daily

        by_date = {d.date().isoformat(): float(v) for d, v in series_values.items()}
        data_points = [by_date.get(d.isoformat()) for d in x_axis]
        series_out.append({
            "key": s.key,
            "label": s.label,
            "color": s.color,
            "data": data_points,
            # Stated explicitly rather than left for the template to infer from
            # gaps in the data: on the last business day of the month the
            # actuals have no gaps either, so gap-sniffing silently redraws
            # them as dashed pace lines.
            "is_reference": s.extend_to_month_end,
        })
        non_null = [v for v in data_points if v is not None]
        latest[s.key] = non_null[-1] if non_null else 0.0

    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "name": cfg.name,
        "title": cfg.title,
        "chart_type": cfg.chart_type,
        "unit": cfg.unit,
        "currency_symbol": cfg.currency_symbol,
        "theme": cfg.theme,
        "logo_url": cfg.logo_url,
        "refresh_seconds": cfg.refresh_seconds,
        "labels": [d.isoformat() for d in x_axis],
        "series": series_out,
        "latest": latest,
    }
