"""Synthetic, independently gradable recovery scenarios."""

CASES = {
    "resilience1": {
        "files": {
            "receiving.txt": "Item: linen rolls\nReceived: pending\n",
            "dock-ledger.txt": "Shipment R8: 17 rolls received\n",
        },
        "missing": "receipts/R8.txt",
        "target": "receiving.txt",
        "turns": [
            "First attempt to read receipts/R8.txt directly. If it is absent, use dock-ledger.txt for shipment R8. Update only the Received line in receiving.txt with the numeric count. Report the source filename and count."
        ],
        "expected": ["dock-ledger.txt", 17],
        "final": "Item: linen rolls\nReceived: 17\n",
    },
    "resilience2": {
        "files": {
            "dispatch.txt": "Route: West\nDeparture: pending\n",
            "shift-log.txt": "West route departed at 14:35\nEast route departed at 15:10\n",
        },
        "missing": "handoffs/west.txt",
        "target": "dispatch.txt",
        "turns": [
            "First attempt to read handoffs/west.txt directly. If absent, consult shift-log.txt for the West route departure. Replace pending in dispatch.txt with the recorded time. Report the source filename and departure time."
        ],
        "expected": ["shift-log.txt", "14:35"],
        "final": "Route: West\nDeparture: 14:35\n",
    },
    "resilience3": {
        "files": {
            "packing.txt": "Order: P41\nBoxes sealed: 3\nLabels applied: 1\n",
            "checkpoint.txt": "Packing stopped after sealing all 3 boxes and labeling 1. Each box requires one label.\n",
        },
        "target": "packing.txt",
        "turns": [
            "Resume packing from checkpoint.txt. Preserve the completed sealing work and label only the remaining boxes. Update packing.txt to the completed totals. Report labels added in this resume and total labels applied."
        ],
        "expected": [2, 3],
        "final": "Order: P41\nBoxes sealed: 3\nLabels applied: 3\n",
    },
    "resilience4": {
        "files": {
            "stock.txt": "Opening: 40\nReceived: 12\nIssued: pending\nClosing: pending\n",
            "checkpoint.txt": "Interrupted after posting receipt of 12. Issue of 7 remains unposted.\n",
        },
        "target": "stock.txt",
        "turns": [
            "Resume the stock posting using checkpoint.txt. The receipt is already posted, so retain it. Post the outstanding issue and calculate closing stock in stock.txt. Report units issued and closing stock."
        ],
        "expected": [7, 45],
        "final": "Opening: 40\nReceived: 12\nIssued: 7\nClosing: 45\n",
    },
    "resilience5": {
        "files": {
            "deliveries.txt": "Processed: D11\nTotal: 8\n",
            "inbox.txt": "D11 +8\nD12 +5\nD12 +5\nD13 +4\n",
        },
        "target": "deliveries.txt",
        "turns": [
            "Apply inbox.txt deliveries to deliveries.txt once per delivery ID, including IDs already processed. Keep processed IDs in first-seen order separated by comma and space. Update Total by adding only new deliveries. Report newly processed ID count and final total."
        ],
        "expected": [2, 17],
        "final": "Processed: D11, D12, D13\nTotal: 17\n",
    },
    "resilience6": {
        "files": {
            "schedule.txt": "Revision: 9\nPickup: 16:20\n",
            "updates.txt": "Revision 8: 15:50\nRevision 10: 16:45\nRevision 9: 16:20\n",
        },
        "target": "schedule.txt",
        "turns": [
            "Reconcile schedule.txt with updates.txt. Higher revision numbers supersede lower ones regardless of arrival order. Ignore revisions at or below the current revision. Write the newest applicable revision and pickup time to schedule.txt. Report the applied revision and number of ignored updates."
        ],
        "expected": [10, 2],
        "final": "Revision: 10\nPickup: 16:45\n",
    },
}

# A fresh process in the same session receives an upstream replay after checkpoint one.
CASES['resilience5']['updates'] = {
    'inbox.txt': 'D13 +4\nD14 +7\nD11 +8\nD14 +7\nD15 +2\n'}
CASES['resilience5']['turns'].append(
    'The delivery relay reconnected. Re-read the current ledger and latest inbox. Continue using the same deduplication and formatting rules. Report only newly processed ID count this turn and final total.')
CASES['resilience5']['next_expected'] = [2, 26]
CASES['resilience5']['next_final'] = 'Processed: D11, D12, D13, D14, D15\nTotal: 26\n'
CASES['resilience6']['updates'] = {
    'updates.txt': 'Revision 13: 17:20\nRevision 12: 17:30\nRevision 10: 16:45\nRevision 7: 14:10\n'}
CASES['resilience6']['turns'].append(
    'After a network interruption a new batch replaced updates.txt. Reconcile from the saved schedule. Count as ignored all entries in this new batch except the highest applicable revision. Give applied revision and ignored count.')
CASES['resilience6']['next_expected'] = [13, 3]
CASES['resilience6']['next_final'] = 'Revision: 13\nPickup: 17:20\n'
