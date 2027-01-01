"""Measure E06 from provider events. Keep transcript text and session identifiers local."""
from pathlib import Path
import argparse
import json
from compaction import events, messages


def read(folder):
    manifest = json.loads((folder/'manifest.json').read_text())
    if manifest != json.loads((folder/'finished.json').read_text()):
        raise ValueError('Missing or inconsistent finish record')
    result = {}
    for engine in ('kb','codex'):
        root=folder/engine
        points=json.loads((root/'checkpoints.json').read_text())
        if len(points)!=len(messages()) or any(p['turn']!=i or p['chars']!=len(task)
                for i,(p,(task,_)) in enumerate(zip(points,messages()),1)):
            raise ValueError('Incomplete series or changed task')
        inputs=outputs=cached=missing=0
        if engine=='kb':
            path,=(root/'project/.kb/agents/sessions').glob('*/events.ndjson')
            context=path.with_name('context.json')
            state=json.loads(context.read_text()) if context.is_file() else {}
            ledger=0
            for event in events(path.read_bytes()):
                data=event['data']
                if event['type']=='llm:end':
                    inputs+=data['promptTokens']
                    outputs+=data['completionTokens']
                    cached+=data.get('cachedTokens') or 0
                    missing+=data.get('cachedTokens') is None
                if event['type']=='agent:end':
                    ledger+=data['tokensUsed']
            aux=[u for u in state.get('usage',[]) if u['category']=='compaction']
            main=inputs
            for u in aux:
                inputs+=u['inputTokens']
                outputs+=u['outputTokens']
                cached+=u['cachedTokens'] or 0
                missing+=u['cachedTokens'] is None
            if ledger!=inputs+outputs or main!=sum(sum(p['mainInput']) for p in points):
                raise ValueError('Agent usage mismatch')
            compacts=[p['turn'] for p in points if p['merged']]
            last=[p['mainInput'][-1] for p in points]
            breakdown=dict(through=[p['through'] for p in points if p['merged']],
                           summaryCosts=points[-1]['compactionUsage'],main=main)
        else:
            path,=(root/'codex-home').glob('sessions/**/*.jsonl')
            compacts=[]
            last=[]
            turn=0
            for event in events(path.read_bytes()):
                d=event.get('payload') or {}
                if d.get('type')=='task_started':
                    turn+=1
                if event['type']=='compacted':
                    compacts.append(turn)
                if d.get('type')=='token_count' and d.get('info'):
                    # The CLI repeats snapshots when it starts compaction.
                    # Use its total once, not the repeated last_token_usage.
                    u=d['info']['total_token_usage']
                    inputs,outputs,cached=u['input_tokens'],u['output_tokens'],u['cached_input_tokens']
                if d.get('type')=='task_complete':
                    last.append(points[turn-1]['newInputs'][-1])
            if len(last)!=len(points) or len(compacts)!=points[-1]['compacts']:
                raise ValueError('External session log mismatch')
            breakdown={}
        result[engine]=dict(passed=sum(p['passed'] for p in points),misses=[p['turn'] for p in points if not p['passed']],
                            calls=sum(p['tools'] for p in points),seconds=round(sum(p['seconds'] for p in points),2),
                            compacts=compacts,input=inputs,output=outputs,reportedCache=cached,cacheUnknown=missing,
                            lastPrompt=last,**breakdown)
    return result


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder',type=Path,nargs='+')
    for folder in parser.parse_args().folder:
        print(folder.name,json.dumps(read(folder),ensure_ascii=False))
