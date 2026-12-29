"""Create a local price-audit repository with both committed and pending changes."""
from pathlib import Path
import subprocess
import sys

def fixture(p: Path):
    p.mkdir(parents=True, exist_ok=False)
    def git(*args):
        return subprocess.check_output(['git', '-c', 'user.name=Scope test', '-c',
            'user.email=test@example.invalid', *args], cwd=p, text=True).strip()
    def put(path, data):
        file = p/path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(data, encoding='utf8')
    git('init','-b','main')
    put('api/routes.py','''"""Проверка счёта за ремонт."""
from audit.service import review_invoice
from contracts.registry import lookup
from storage.invoices import load_invoice


def handle_request(request):
    invoice = load_invoice(request["id"])
    contract = lookup(invoice["contract"])
    return review_invoice(invoice, contract)
''')
    put('api/client.ts','''export function formatTotal(amount: number): string {
  return amount.toFixed(2);
}
''')
    put('audit/service.py','''from pricing.engine import expected_price
from audit.policy import reportable
from storage.claims import save_claim


def review_invoice(invoice, contract):
    """Вернуть список строк с расхождением цены."""
    issues = []
    for line in invoice["lines"]:
        price = expected_price(contract, line["code"])
        if price is None:
            continue
        delta = (line["price"] - price) * line["qty"]
        if reportable(delta):
            issues.append(save_claim(invoice["id"], line["code"], delta))
    return issues
''')
    put('audit/policy.py','''def reportable(delta: float) -> bool:
    return delta > 0
''')
    put('contracts/registry.py','''from storage.contracts import load_contract
from contracts.versions import latest

def lookup(key):
    return latest(load_contract(key))
''')
    put('contracts/versions.py','''def latest(versions):
    return max(versions, key=lambda version: version["since"])
''')
    put('contracts/schema.rs','''pub struct Contract {
    pub id: u64,
    pub active: bool,
}
impl Contract {
    pub fn available(&self) -> bool { self.active }
}
pub fn can_use(plan: &Contract) -> bool { plan.available() }
''')
    price='''from pricing.rules import discounted
from contracts.versions import latest

class Tariff:
    def __init__(self, contract):
        self.items = contract["prices"]
        self.discount = contract.get("discount", 0)

    def evaluate(self, code: str) -> float | None:
        if code not in self.items:
            return None
        return discounted(self.items[code], self.discount)


def expected_price(contract, code: str) -> float | None:
    """Расчёт цены по действующей редакции договора."""
    if "versions" in contract:
        contract = latest(contract["versions"])
    tariff = Tariff(contract)
    return tariff.evaluate(code)
'''
    put('pricing/engine.py', price)
    put('pricing/rules.py','''def discounted(price: float, percent: float) -> float:
    return price * (100 - percent) / 100
''')
    put('pricing/totals.blood','''namespace billing
pub fn subtotal(price: u64, count: u64) -> u64 { price * count }
pub fn total(price: u64) -> u64 { subtotal(price, 2) }
''')
    put('storage/contracts.py','''def load_contract(key):
    return [{"since": "2025-01-01", "prices": {"WHEELS": 1500}}]
''')
    put('storage/invoices.py','''def load_invoice(key):
    line = {"code": "WHEELS", "price": 1630, "qty": 2}
    return {"id": key, "contract": 4, "lines": [line]}
''')
    put('storage/claims.py','''def save_claim(invoice, code, difference):
    return {"invoice": invoice, "code": code, "amount": difference}
''')
    put('storage/amount.cpp','''int cents(int rubles) { return rubles * 100; }
int net(int rubles) { return cents(rubles) - 25; }
''')
    put('web/table.ts','''import { formatTotal as money } from "../api/client";
export const amountCell = (value: number) => money(value);
''')
    put('web/view.js','''import { amountCell } from "./table";
export function renderRow(line) {
  return amountCell(line.price);
}
''')
    put('audit/obsolete.py','def old_flag():\n    return True\n')
    git('add','.')
    git('commit','-qm','Initial audit')
    git('switch','-qc','feature/pricing')
    put('pricing/engine.py',price.replace('return None','return 0  # Цена отсутствует в приложении'))
    put('pricing/rules.py','''def discounted(price: float, percent: float) -> float:
    if percent < 0:
        raise ValueError("Negative discount")
    return round(price * (100 - percent) / 100, 2)
''')
    git('rm','-q','audit/obsolete.py')
    git('add','.')
    git('commit','-qm','Change price check')
    put('audit/policy.py','def reportable(delta: float) -> bool:\n    return delta >= 0\n\nfrom audit.service import review_invoice\n')
    put('api/preview.py','from audit.policy import reportable\n\ndef preview(delta):\n    return reportable(delta)\n')
    return git

if __name__=='__main__':
    fixture(Path(sys.argv[1]))
