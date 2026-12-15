// What this computer is called in Feishu. A bridge started with a machine name (start.sh --name,
// which start.sh --on gives the remote machine; kept in FEISHU_BRIDGE_MACHINE) writes its own
// terminals, folders and places the way the computer that added the machine does ("sgbox/t7",
// "sgbox:~/code"), and names its group after the machine. Without a name it is "本机". No I/O.

const CHAT_NAME = "Herdr Agents";

// This machine's name, or null.
export const machineName = () => process.env.FEISHU_BRIDGE_MACHINE || null;

// A terminal's address as Feishu shows it. hc's own address for a local one is bare ("t7").
export function shownAddress(address) {
  const text = String(address);
  const name = machineName();
  return text.includes("/") || !name ? text : `${name}/${text}`;
}

// The topic group's name: two bridges' groups must be told apart.
export const chatName = () => (machineName() ? `${CHAT_NAME} · ${machineName()}` : CHAT_NAME);
