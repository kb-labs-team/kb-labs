"""Synthetic interruption and fallback fixtures."""

CASES = {
    'resilience1': dict(files={
        'transfer.txt': 'Parcel: P17\nMass grams: pending\n',
        'weighbridge.txt': 'Scale record for P17: 840 grams\nScale record for P18: 620 grams\n',
    }, missing='scales/P17.txt', target='transfer.txt',
        turns=['First attempt to read scales/P17.txt directly. If absent, use weighbridge.txt for parcel P17. Replace pending in transfer.txt with the mass in grams. Report the source filename and mass.'],
        expected=['weighbridge.txt', 840], final='Parcel: P17\nMass grams: 840\n'),
    'resilience2': dict(files={
        'register.txt': 'Batch: B6\nInspection result: pending\n',
        'inspection-roll.txt': 'Batch B5 inspection result: accepted\nBatch B6 inspection result: rework\n',
    }, missing='inspection/B6.txt', target='register.txt',
        turns=['First attempt to read inspection/B6.txt directly. If absent, use inspection-roll.txt for batch B6. Fill the pending inspection result in register.txt. Report the source filename and result.'],
        expected=['inspection-roll.txt', 'rework'], final='Batch: B6\nInspection result: rework\n'),
    'resilience3': dict(files={
        'shipment.txt': 'Packed: A, B, C\nDispatched: A\nAwaiting: B, C\n',
        'dispatch-checkpoint.txt': 'Dispatch of B succeeded before interruption. Dispatch of C has not started. A was already dispatched.\n',
    }, target='shipment.txt',
        turns=['Resume the shipment record from dispatch-checkpoint.txt. Move only the newly dispatched item from Awaiting to Dispatched, preserving list order. Report number moved and total dispatched.'],
        expected=[1, 2], final='Packed: A, B, C\nDispatched: A, B\nAwaiting: C\n'),
    'resilience4': dict(files={
        'balance.txt': 'Opening credits: 85\nDebit posted: 23\nCredit pending: pending\nBalance: pending\n',
        'posting-checkpoint.txt': 'The debit of 23 is already posted. A credit of 16 remains to be posted. Balance equals opening credits minus debit plus credit.\n',
    }, target='balance.txt',
        turns=['Resume posting using posting-checkpoint.txt. Keep the existing debit and all field labels. Replace the two pending values after the colons in balance.txt with the credit and balance. Report the credit and resulting balance.'],
        expected=[16, 78], final='Opening credits: 85\nDebit posted: 23\nCredit pending: 16\nBalance: 78\n'),
    'resilience5': dict(files={
        'meter.txt': 'Seen: M1\nUnits: 11\n',
        'readings.txt': 'Batch 1: Reading M1 contributes 11 units\nBatch 1: Reading M2 contributes 4 units\nBatch 1: Reading M2 contributes 4 units\nBatch 1: Reading M3 contributes 9 units\n',
    }, target='meter.txt',
        turns=['Apply readings.txt to meter.txt once per reading ID across batches. Append new IDs to Seen in first-seen order separated by comma and space. Add only new units. Report new ID count and final units.',
               'A new batch replaced readings.txt. Re-read meter.txt and readings.txt and apply the same rules. Report new ID count this turn and final units.'],
        expected=[2, 24], final='Seen: M1, M2, M3\nUnits: 24\n',
        updates={'readings.txt': 'Batch 2: Reading M3 contributes 9 units\nBatch 2: Reading M4 contributes 6 units\nBatch 2: Reading M2 contributes 4 units\nBatch 2: Reading M4 contributes 6 units\nBatch 2: Reading M5 contributes 2 units\n'},
        next_expected=[2, 32], next_final='Seen: M1, M2, M3, M4, M5\nUnits: 32\n'),
    'resilience6': dict(files={
        'roster.txt': 'Edition: 4\nDesk: north\n',
        'roster-feed.txt': 'Batch 1: Candidate edition 6 assigns east\nBatch 1: Candidate edition 5 assigns south\nBatch 1: Candidate edition 4 assigns north\n',
    }, target='roster.txt',
        turns=['Reconcile roster.txt with roster-feed.txt. Choose the highest edition strictly newer than the saved edition. Write its edition and desk to roster.txt. Report applied edition and number of feed entries not selected.',
               'The feed has been replaced after an interruption. Re-read the saved roster and new feed. Apply the same rule and report applied edition and number of feed entries not selected in this batch.'],
        expected=[6, 2], final='Edition: 6\nDesk: east\n',
        updates={'roster-feed.txt': 'Batch 2: Candidate edition 8 assigns west\nBatch 2: Candidate edition 9 assigns south\nBatch 2: Candidate edition 7 assigns north\nBatch 2: Candidate edition 6 assigns east\n'},
        next_expected=[9, 3], next_final='Edition: 9\nDesk: south\n'),
}
