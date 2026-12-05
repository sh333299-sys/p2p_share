// src/utils/signaling.js
// Tiny MQTT-over-WebSocket pairing bus for the 4-digit code.
//
// The 4-digit code maps both devices to the same public topic on a free MQTT
// broker. This replaces ntfy.sh, whose free tier is capped at ~250 messages a
// day per IP (and 60 per 5 minutes), which made pairing fail with "code not
// found" as soon as the limit was hit. MQTT has no per-IP publish quota and is
// real-time, so the sender can simply re-publish the offer every few seconds
// until the receiver appears.
import Paho from "paho-mqtt";

const BROKERS = [
  { host: "broker.emqx.io", port: 8084, path: "/mqtt" },
  { host: "test.mosquitto.org", port: 8081, path: "/mqtt" },
  { host: "broker.hivemq.com", port: 8884, path: "/mqtt" }
];

export function signalTopics(code) {
  const base = `p2p_share/v2/${code}`;
  return { offer: `${base}/offer`, answer: `${base}/answer` };
}

function newClientId() {
  return `p2p_${Math.random().toString(16).slice(2, 10)}${Date.now().toString(16)}`;
}

function connectOne(broker) {
  return new Promise((resolve, reject) => {
    let client;
    try {
      client = new Paho.Client(broker.host, broker.port, broker.path, newClientId());
    } catch (err) {
      reject(err);
      return;
    }

    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try {
          client.disconnect();
        } catch (e) {}
        reject(err);
      } else {
        resolve(client);
      }
    };

    const timer = setTimeout(() => finish(new Error("Signaling timeout")), 10000);

    client.connect({
      useSSL: true,
      cleanSession: true,
      timeout: 8,
      keepAliveInterval: 30,
      onSuccess: () => finish(null),
      onFailure: (err) => finish(err || new Error("Signaling connection failed"))
    });
  });
}

// Tries the public brokers in order and returns the first connected client.
export async function connectSignalBroker() {
  let lastError = null;
  for (const broker of BROKERS) {
    try {
      return await connectOne(broker);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("No signaling server available");
}

export function listen(client, topic, handler) {
  client.onMessageArrived = (message) => {
    if (message.destinationName !== topic) return;
    handler(message.payloadString);
  };
  client.subscribe(topic, { qos: 0 });
}

export function publish(client, topic, payload) {
  try {
    const message = new Paho.Message(JSON.stringify(payload));
    message.destinationName = topic;
    message.qos = 0;
    client.send(message);
    return true;
  } catch (err) {
    return false;
  }
}
