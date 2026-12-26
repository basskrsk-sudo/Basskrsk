"""Verify the synthetic PDF's physical lines, not merely its JSON."""
import pathlib
import re
import sys

raw = pathlib.Path(sys.argv[1]).read_text()
text = " ".join(raw.split())
expected = [
    "К оплате: 394 ₽",
    "Выплачено 25.12.2026, 14:32 (по учёту)",
    "Сердце говяжье (50 г) × 2",
    "Лёгкое говяжье (30 г) × 1",
    "Рекомендатель · бонусы за рекомендации: 500 ₽",
    "Владелец · Тестовая точка: 400 ₽",
    "Точка: Тестовая точка",
]
missing = [x for x in expected if x not in text]
assert not missing, "Missing PDF content: " + repr(missing)
rows = {}
for line in raw.splitlines():
    m = re.match(r"^\s*24\.12\.26\s+18:07\s+№(\d+)\b(.*)$", line)
    if m:
        idx = int(m.group(1))
        assert idx not in rows, f"Duplicate sale row {idx}"
        rows[idx] = " ".join(m.group(2).split())
assert set(rows) == set(range(1, 66)), f"Missing physical sale lines: {set(range(1,66))-set(rows)}"
assert re.search(r"600\s+15% \+ 5%\s+120\s+А", rows[1]), rows[1]
assert re.search(r"Трахея говяжья \(колечки\) \(100 г\) × 1\s+100\s+20%\s+20$", rows[2]), rows[2]
assert re.search(r"100\s+20%\s+20\s+В$", rows[3]), rows[3]
assert all("Тестовая точка" not in row and "Не закрыто" not in row and "в отчёте" not in row for row in rows.values())
assert text.count("Точка: Тестовая точка") == 1
assert "в отчёте" not in " ".join(rows.values())
assert text.index("К оплате: 394 ₽") < text.index("Начисления за закрытый период")
assert "К отдельной выплате:" not in text
print("Verified 65 single-line sale rows, grouped rates, amounts, statuses and full basket text")
