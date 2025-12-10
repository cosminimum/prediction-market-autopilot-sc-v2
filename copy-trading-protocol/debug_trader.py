
import requests
import pandas as pd
from datetime import datetime
import time

# Config
ADDRESS = "0xe00740bce98a594e26861838885ab310ec3b548c"
LIMIT = 2000 # Fetch 2000 to check
API_URL = "https://data-api.polymarket.com/trades"

def fetch_trades():
    all_trades = []
    offset = 0
    
    print(f"Fetching trades for {ADDRESS}...")
    
    while len(all_trades) < LIMIT:
        try:
            resp = requests.get(API_URL, params={'user': ADDRESS, 'limit': 100, 'offset': offset})
            data = resp.json()
            
            if not data:
                print("No more data.")
                break
                
            all_trades.extend(data)
            offset += len(data)
            print(f"Fetched {len(all_trades)} trades...")
            time.sleep(0.2)
            
        except Exception as e:
            print(f"Error: {e}")
            break
            
    return all_trades

trades = fetch_trades()
print(f"\nTotal trades fetched: {len(trades)}")

# Analyze
df = pd.DataFrame(trades)

# Check uniqueness
# Polymarket trades usually have an 'id' or 'match_id'
if 'id' in df.columns:
    unique_ids = df['id'].nunique()
    print(f"Unique Trade IDs: {unique_ids}")
else:
    print("No 'id' field found in response.")
    print(f"Columns: {df.columns.tolist()}")

# Check timestamps
if 'timestamp' in df.columns:
    # timestamps are usually unix seconds or iso strings
    # Let's inspect the first one
    sample_ts = df['timestamp'].iloc[0]
    print(f"Sample timestamp: {sample_ts}")
    
    try:
        df['ts_dt'] = pd.to_numeric(df['timestamp'])
        min_ts = df['ts_dt'].min()
        max_ts = df['ts_dt'].max()
        
        print(f"Time Range: {datetime.fromtimestamp(min_ts)} to {datetime.fromtimestamp(max_ts)}")
        print(f"Duration: {(max_ts - min_ts)/3600:.2f} hours")
    except:
        print("Could not parse timestamps.")

# Check Markets
if 'market' in df.columns:
    unique_markets = df['market'].nunique()
    print(f"Unique Markets: {unique_markets}")
    print("\nTop 5 Markets by trade count:")
    print(df['market'].value_counts().head())

