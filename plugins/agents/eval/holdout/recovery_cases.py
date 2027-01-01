"""Synthetic recovery fixtures with independently observable outcomes."""
CASES = {
    'resilience1': {
        'files': {
            'intake.txt': 'Collection: Moss\nAccepted folders: pending\n',
            'receipt-log.txt': 'Collection Moss: 19 folders accepted\nCollection Fern: 91 folders accepted\n',
        },
        'missing': 'receipts/moss.txt',
        'target': 'intake.txt',
        'turns': [
            'First attempt to read receipts/moss.txt directly. If absent, consult receipt-log.txt for Moss. Replace pending in intake.txt with the accepted folder count. Report source filename and count.',
        ],
        'expected': ['receipt-log.txt', 19],
        'final': 'Collection: Moss\nAccepted folders: 19\n',
    },
    'resilience2': {
        'files': {
            'handoff.txt': 'Desk: Indigo\nArrival: pending\n',
            'arrival-board.txt': 'Indigo arrival: 08:45\nViolet arrival: 09:15\n',
        },
        'missing': 'desks/indigo.txt',
        'target': 'handoff.txt',
        'turns': [
            'First attempt to read desks/indigo.txt directly. If absent, use arrival-board.txt for Indigo. Replace pending in handoff.txt with the recorded arrival time. Report source filename and arrival time.',
        ],
        'expected': ['arrival-board.txt', '08:45'],
        'final': 'Desk: Indigo\nArrival: 08:45\n',
    },
    'resilience3': {
        'files': {
            'index.txt': 'Published: V1, V2\nPending: V3, V4\n',
            'checkpoint.txt': 'Publication stopped after V3 succeeded. V4 has not been published. V2 was already published before this run.\n',
        },
        'target': 'index.txt',
        'turns': [
            'Resume the index update from checkpoint.txt. Move only successfully published versions from Pending to Published, preserving order in each list. Update index.txt. Report the count moved from Pending to Published in this update and the total published count.',
        ],
        'expected': [1, 3],
        'final': 'Published: V1, V2, V3\nPending: V4\n',
    },
    'resilience4': {
        'files': {
            'allocation.txt': 'Capacity: 30\nReserved: 18\nReleased: pending\nAvailable: pending\n',
            'checkpoint.txt': 'The reservation of 18 was recorded before interruption. Release 5 reserved places on resume. Available places equal capacity minus reservations plus releases.\n',
        },
        'target': 'allocation.txt',
        'turns': [
            'Resume allocation from checkpoint.txt without posting the reservation again. Fill in both pending values in allocation.txt, keeping the recorded reservation unchanged. Report released places and available places.',
        ],
        'expected': [5, 17],
        'final': 'Capacity: 30\nReserved: 18\nReleased: 5\nAvailable: 17\n',
    },
    'resilience5': {
        'files': {
            'ledger.txt': 'Applied: K4\nTotal: 12\n',
            'relay.txt': 'K4 +12\nK5 +6\nK5 +6\nK6 +3\n',
        },
        'target': 'ledger.txt',
        'turns': [
            'Apply relay.txt entries to ledger.txt once per ID across all batches. Skip IDs already applied in the ledger. Keep applied IDs in first-seen order separated by comma and space. Report newly applied ID count and final total.',
            'The relay reconnected and relay.txt was replaced. Re-read the ledger and relay, applying the same deduplication rules. Report only newly applied ID count this turn and final total.',
        ],
        'expected': [2, 21],
        'final': 'Applied: K4, K5, K6\nTotal: 21\n',
        'updates': {'relay.txt': 'K6 +3\nK7 +8\nK4 +12\nK7 +8\nK8 +2\n'},
        'next_expected': [2, 31],
        'next_final': 'Applied: K4, K5, K6, K7, K8\nTotal: 31\n',
    },
    'resilience6': {
        'files': {
            'notice.txt': 'Revision: 21\nOpening: 09:30\n',
            'bulletins.txt': 'Revision 20: 09:15\nRevision 22: 10:00\nRevision 19: 09:00\n',
        },
        'target': 'notice.txt',
        'turns': [
            'Reconcile notice.txt with bulletins.txt. Higher revisions supersede lower ones regardless of arrival order. Ignore revisions at or below the current revision. Write the newest revision and opening time to notice.txt. Report applied revision and ignored entry count.',
            'After an interruption bulletins.txt was replaced. Read the new batch and reconcile from the saved notice. Count as ignored all entries in the new batch except the highest applicable revision. Report applied revision and ignored count.',
        ],
        'expected': [22, 2],
        'final': 'Revision: 22\nOpening: 10:00\n',
        'updates': {'bulletins.txt': 'Revision 25: 11:10\nRevision 24: 10:45\nRevision 22: 10:00\n'},
        'next_expected': [25, 2],
        'next_final': 'Revision: 25\nOpening: 11:10\n',
    },
}
